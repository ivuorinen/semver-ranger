import {
  constraintFields,
  expectRecord,
  expectString,
  isRecord,
  optionalString
} from '../guards.ts'
import type { Package } from '../types.ts'
import type { InstallSets } from './reach.ts'

const NODE_MODULES = 'node_modules/'
// The patterns below spell an optional scope as an alternative (`@s/x|x`), never as
// `(?:@s\/)?x`: a quantified group around a quantifier reads as backtracking-prone.
// A v1 alias keeps its real package in the version field: "npm:string-width@4.2.3".
const V1_ALIAS = /^npm:(@[^/]+\/[^@]+|[^@]+)@(.+)$/u
// A v1 entry outside a registry has its source in the version field instead of a version.
const REGISTRY_VERSION = /^\d/u
// A registry tarball is `<name>/-/<file>.tgz`, with the scope repeated before the
// file on GitLab. A GitLab archive also has `/-/`, but more segments after it.
// GitHub Packages is the one common registry with neither.
const REGISTRY_TARBALL =
  /^https?:\/\/(?:.*\/-\/(?:@[^/]+\/[^/]+|[^/]+)\.tgz|npm\.pkg\.github\.com\/download\/)/u
// How npm names a folder with no recorded name: its last segment, plus any scope above it.
// This matches the shortest prefix ending at a `/` before such a name, so a scope is
// only ever a whole segment; a key with no name after its last `/` matches nothing.
const FOLDER_PREFIX = /^.*?(?:^|\/)(?=@[^/]+\/[^/]+$|[^/]+$)/u

const LOCK = 'unrecognised package-lock.json:'

/**
 * One installed copy, read from an entry whose fields have been checked. The
 * entries themselves stay `unknown` until then: typed as npm writes them, a
 * cast claimed checks that never ran, and junk values crashed later stages.
 */
interface LockEntry {
  pkg: Package
  /** npm marked the entry as reached only through dev dependencies */
  dev: boolean
}

/**
 * Reads the installed name from a v2/v3 `packages` key.
 * @param {string} key A key containing at least one `node_modules/` segment.
 * @returns {string} The last segment, which is the name the package is installed under.
 */
function installName(key: string): string {
  return key.slice(key.lastIndexOf(NODE_MODULES) + NODE_MODULES.length)
}

/**
 * Builds a Package from a v2/v3 entry.
 *
 * A key with no `node_modules/` segment is a workspace member, which would
 * otherwise be named after its directory and fail every registry lookup. npm
 * records an alias's real package in `name`, and that is the name the registry
 * knows; the installed name is kept for reading node_modules. A `name` or
 * `resolved` that is not a string stops the run before any lookup, so it never
 * reaches a registry.
 * @param {string} key The entry's key in `packages`.
 * @param {Record<string, unknown>} entry The lockfile entry.
 * @param {string} version The entry's version.
 * @returns {Package} The parsed package.
 * @throws {Error} If `name` or `resolved` is present and not a string, or a
 * constraint field cannot be read (see constraintFields).
 */
function v2Package(key: string, entry: Record<string, unknown>, version: string): Package {
  const at = JSON.stringify(key)
  const recorded = optionalString(entry.name, `${LOCK} "name" of ${at} is not a string`)
  const resolved = optionalString(entry.resolved, `${LOCK} "resolved" of ${at} is not a string`)
  const constraints = constraintFields(entry, `${LOCK} entry ${at}`)
  const metadata = { version, ...constraints, hasMetadata: true as const }
  if (!key.includes(NODE_MODULES)) {
    return { name: recorded ?? key.replace(FOLDER_PREFIX, ''), unpublished: true, ...metadata }
  }
  const installed = installName(key)
  const name = recorded ?? installed
  const fromRegistry = typeof resolved === 'undefined' || REGISTRY_TARBALL.test(resolved)
  return {
    name,
    ...(name !== installed && { alias: installed }),
    ...(!fromRegistry && { unpublished: true }),
    ...metadata
  }
}

/**
 * Builds a Package from a v1 entry.
 * @param {string} installed The name the package is installed under.
 * @param {string} recorded The entry's `version` field.
 * @returns {Package} The parsed package.
 */
function v1Package(installed: string, recorded: string): Package {
  const [, name = installed, version = recorded] = V1_ALIAS.exec(recorded) ?? []
  return {
    name,
    version,
    ...(name !== installed && { alias: installed }),
    ...(!REGISTRY_VERSION.test(version) && { unpublished: true })
  }
}

/**
 * Lists a v1 tree, including versions nested under each entry.
 *
 * Only the top level used to be read, so every non-hoisted version, usually the
 * older and more restrictive one, was missing from the analysis. Every v1 entry
 * has a version: without one, the entry became a package with no version.
 * @param {unknown} deps One level of the tree, absent at a leaf.
 * @param {string} block The level's field, as an error message names it.
 * @returns {LockEntry[]} Every entry at this level and below.
 * @throws {Error} If a level or an entry is not an object, or a version is not a string.
 */
function v1Entries(deps: unknown, block: string): LockEntry[] {
  const level = expectRecord(deps ?? {}, `${LOCK} ${block} is not an object`)
  return Object.entries(level).flatMap(([installed, value]) => {
    const at = JSON.stringify(installed)
    const dep = expectRecord(value, `${LOCK} entry ${at} is not an object`)
    const version = expectString(dep.version, `${LOCK} "version" of ${at} is not a string`)
    return [
      { pkg: v1Package(installed, version), dev: dep.dev === true },
      ...v1Entries(dep.dependencies, `"dependencies" of ${at}`)
    ]
  })
}

/**
 * Lists a v2/v3 `packages` block. The root entry describes the project itself,
 * and an entry without a version is a link, which npm also lists under the
 * target's own key; both are skipped.
 * @param {unknown} packages The `packages` block.
 * @returns {LockEntry[]} The block's entries.
 * @throws {Error} If the block or an entry is not an object, or an identity field
 * is present and not a string.
 */
function v2Entries(packages: unknown): LockEntry[] {
  const block = expectRecord(packages ?? {}, `${LOCK} "packages" is not an object`)
  return Object.entries(block).flatMap(([key, value]) => {
    if (key === '') return []
    const at = JSON.stringify(key)
    const entry = expectRecord(value, `${LOCK} entry ${at} is not an object`)
    const version = optionalString(entry.version, `${LOCK} "version" of ${at} is not a string`)
    if (typeof version === 'undefined') return []
    return [{ pkg: v2Package(key, entry, version), dev: entry.dev === true }]
  })
}

/**
 * Lists every installed entry of a lockfile, including repeated copies. Keys
 * reach error messages through JSON.stringify, so a newline or escape sequence
 * in one cannot start a line or restyle the terminal.
 * @param {Record<string, unknown>} lock The parsed lockfile.
 * @returns {LockEntry[]} The lockfile's entries.
 * @throws {Error} If an entry or a block does not have the shape npm writes.
 */
function lockEntries(lock: Record<string, unknown>): LockEntry[] {
  if (lock.lockfileVersion === 1) return v1Entries(lock.dependencies, '"dependencies"')
  return v2Entries(lock.packages)
}

/**
 * Parses package-lock.json text and checks that its root is an object.
 *
 * A `null` root reached destructuring as a TypeError, which the CLI prints as a
 * programming error with a stack trace instead of naming the problem; the pnpm
 * and Yarn Berry parsers already refused a root that is not a mapping.
 * @param {string} content The raw JSON string content of the lockfile.
 * @returns {Record<string, unknown>} The parsed lockfile.
 * @throws {Error} If the content is not JSON or its root is not an object.
 */
function readLock(content: string): Record<string, unknown> {
  const lock: unknown = JSON.parse(content)
  if (!isRecord(lock)) {
    throw new Error('unrecognised package-lock.json: expected an object')
  }
  return lock
}

/**
 * Parses an npm package-lock.json file and returns a list of packages.
 * Supports lockfile versions 1, 2, and 3.
 *
 * The version is validated rather than inferred: a missing or non-numeric
 * `lockfileVersion` used to fall through to the v1 shape, which reads
 * `dependencies` and so returned an empty list for anything that was not a v1
 * lockfile — reporting a malformed file as one with no dependencies.
 *
 * Copies are merged by real `name@version`, as the other parsers do. Keyed on
 * the installed name, an alias and its real package were listed twice, which
 * doubled their rows and could blame the wrong package for a conflict.
 * @param {string} content The raw JSON string content of the lockfile.
 * @returns {Package[]} Array of parsed packages with version and engine info.
 * @throws {Error} If the root is not an object, lockfileVersion is missing,
 * non-numeric, or unsupported, or an entry does not have the shape npm writes.
 */
export function parseNpmLockfile(content: string): Package[] {
  const lock = readLock(content)
  const { lockfileVersion } = lock

  if (typeof lockfileVersion !== 'number' || !Number.isFinite(lockfileVersion)) {
    throw new Error('unrecognised package-lock.json: expected a numeric "lockfileVersion" field')
  }
  if (![1, 2, 3].includes(lockfileVersion)) {
    throw new Error(`unsupported package-lock.json lockfileVersion: ${String(lockfileVersion)}`)
  }

  const result: Package[] = []
  const seen = new Set<string>()
  for (const { pkg } of lockEntries(lock)) {
    const dedupKey = `${pkg.name}@${pkg.version}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    result.push(pkg)
  }
  return result
}

/**
 * Sorts a lockfile's packages by the `dev` flag npm writes on each entry.
 *
 * npm computes the flag from its full graph, covering optional dependencies,
 * workspaces, peers and nested copies, so there is nothing to work out here.
 * @param {string} content The raw JSON string content of the lockfile.
 * @returns {InstallSets} What production and dev installs bring in.
 * @throws {Error} If the content is not JSON, its root is not an object, or an
 * entry does not have the shape npm writes.
 */
export function npmInstallSets(content: string): InstallSets {
  const sets: InstallSets = { production: new Set(), dev: new Set() }
  for (const { pkg, dev } of lockEntries(readLock(content))) {
    const set = dev ? sets.dev : sets.production
    set.add(`${pkg.name}@${pkg.version}`)
  }
  return sets
}
