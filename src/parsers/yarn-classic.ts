import { globSync } from 'node:fs'
import { dirname, join } from 'node:path'
import semver from 'semver'
import type { Package, PackageDeps } from '../types.ts'
import { readProjectManifest } from './detect.ts'
import { reach, type InstallSets, type LockNode } from './reach.ts'

const SPECIFIER = /"([^"]+)"|([^\s,"]+)/gu
const PACKAGE_NAME = /^(@[^/]+\/[^@]+|[^@]+)@/u
// "alias@npm:real@^1". A plain "pkg@npm:^1" has no second @ and does not match.
const NPM_ALIAS = /^(?:@[^/]+\/[^@]+|[^@]+)@npm:(@[^/]+\/[^@]+|[^@]+)@/u
// A git, file or tarball source: "github:me/foo", "me/foo", "file:./foo".
const NON_REGISTRY_RANGE = /^(?!npm:).*[:/]/u
// Exactly two spaces: a dependency named "version" sits at four, inside `dependencies:`.
const VERSION = /^ {2}version "?([^"\s]+)"?$/u
// Yarn quotes scoped names and most ranges, so closing quotes have to be allowed.
const DEPENDENCY = /^ {4}"?([^"\s]+)"? "?([^"]*)"?$/u

interface HeaderName {
  specifier: string
  installed: string
  real: string
  unpublished: boolean
}

/**
 * Splits lockfile content into lines, tolerating a BOM and CRLF line endings.
 * @param {string} content The raw string content of the yarn.lock file.
 * @returns {string[]} The lines of the file.
 */
function lockLines(content: string): string[] {
  return content.replace(/^\ufeff/u, '').split(/\r?\n/u)
}

/**
 * Extracts the package names from an entry header such as `foo@^1, "@a/b@^2":`.
 * @param {string} header The entry header line, including its trailing colon.
 * @returns {HeaderName[]} One item per specifier; a merged header can hold aliases.
 */
function parseHeaderNames(header: string): HeaderName[] {
  return [...header.slice(0, -1).matchAll(SPECIFIER)].flatMap(([, quoted, bare]) => {
    const specifier = (quoted ?? bare) as string
    const installed = PACKAGE_NAME.exec(specifier)?.[1]
    if (typeof installed === 'undefined') return []
    return [
      {
        specifier,
        installed,
        real: NPM_ALIAS.exec(specifier)?.[1] ?? installed,
        unpublished: NON_REGISTRY_RANGE.test(specifier.slice(installed.length + 1))
      }
    ]
  })
}

/**
 * Parses a Yarn Classic (v1) lockfile and returns a list of packages.
 *
 * An alias specifier names the real package after `npm:`, and that is the name
 * the registry knows; analysing the alias looked up a package that does not
 * exist, or an unrelated one that does.
 * @param {string} content The raw string content of the yarn.lock file.
 * @returns {Package[]} Array of parsed packages with name and version.
 * @throws {Error} If a line is neither an entry header, an entry field nor a comment.
 */
export function parseYarnClassicLockfile(content: string): Package[] {
  const seen = new Set<string>()
  const result: Package[] = []
  let names: HeaderName[] = []

  for (const [index, line] of lockLines(content).entries()) {
    if (line === '' || line.startsWith('#')) continue

    if (!line.startsWith(' ')) {
      // Unindented means a new entry. Anything else here, such as a merge conflict
      // marker, would otherwise silently drop packages from the analysis.
      if (!line.endsWith(':')) {
        throw new Error(`Failed to parse yarn classic lockfile: invalid line ${index + 1}`)
      }
      names = parseHeaderNames(line)
      continue
    }

    const version = VERSION.exec(line)?.[1]
    if (typeof version === 'undefined') continue
    for (const { installed, real, unpublished } of names) {
      const dedupKey = `${real}@${version}`
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)
      const aliased = !names.some(other => other.installed === real)
      result.push({
        name: real,
        version,
        ...(aliased && { alias: installed }),
        ...(unpublished && { unpublished })
      })
    }
  }

  return result
}

/**
 * Indexes a lockfile's entries by every specifier that resolves to them.
 *
 * Only `dependencies:` and `optionalDependencies:` hold lines indented by four,
 * and yarn installs both in production.
 * @param {string} content The raw string content of the yarn.lock file.
 * @returns {Map<string, LockNode>} Nodes by `name@range` specifier.
 */
function classicNodes(content: string): Map<string, LockNode> {
  const nodes = new Map<string, LockNode>()
  let node: LockNode = { id: '', deps: [] }

  for (const line of lockLines(content)) {
    if (!line.startsWith(' ')) {
      const names = parseHeaderNames(line)
      node = { id: names[0]?.real ?? '', deps: [] }
      for (const { specifier } of names) nodes.set(specifier, node)
      continue
    }
    const version = VERSION.exec(line)?.[1]
    if (typeof version !== 'undefined') node.id += `@${version}`
    const [, dep = '', range = ''] = DEPENDENCY.exec(line) ?? []
    if (dep !== '') node.deps.push(`${dep}@${range}`)
  }

  return nodes
}

/**
 * Reads a manifest the filter cannot do without.
 *
 * A member's used to be skipped without a word: its production dependencies
 * stopped being roots, so what only they need looked dev-only and `--no-dev`
 * removed it. The root's read as `{}`: the CLI checks it before the registry
 * pass, but this reads it again afterwards, and one removed in between made no
 * package dev-only, passing the whole lockfile off as production.
 * @param {string} dir Directory holding the package.json.
 * @returns {PackageDeps} The parsed manifest.
 * @throws {Error} If the package.json is missing, cannot be read or parsed, or is null.
 */
function requiredManifest(dir: string): PackageDeps {
  const { deps, error } = readProjectManifest(dir)
  if (deps === null) {
    const reason = error === null ? '' : `: ${error}`
    throw new Error(`--no-dev needs a readable package.json in ${dir}${reason}`)
  }
  return deps
}

/**
 * Reads the root manifest and those of its workspace members.
 *
 * yarn.lock does not record workspaces at all, so their dependencies can only be
 * found on disk.
 *
 * The workspaces field is checked rather than trusted: package.json is cast to
 * its type unchecked, so `"workspaces": { "packages": "packages/*" }` reached
 * `.flatMap` as a string and crashed with a stack trace, and a string
 * `workspaces` was read as no workspaces at all.
 * @param {string} projectDir Directory holding the root package.json.
 * @returns {PackageDeps[]} The root manifest and every member's.
 * @throws {Error} If the workspaces field is not a list of patterns, or the root's
 * or a member's package.json is unusable (see requiredManifest).
 */
function projectManifests(projectDir: string): PackageDeps[] {
  const root = requiredManifest(projectDir)
  const workspaces: unknown = root.workspaces
  const inObject =
    typeof workspaces === 'object' && workspaces !== null && !Array.isArray(workspaces)
  const patterns: unknown = inObject
    ? ((workspaces as { packages?: unknown }).packages ?? [])
    : (workspaces ?? [])
  if (!Array.isArray(patterns) || !patterns.every(pattern => typeof pattern === 'string')) {
    throw new Error(
      `--no-dev cannot read the workspaces field of ${join(projectDir, 'package.json')}`
    )
  }
  const members = patterns.flatMap(pattern =>
    globSync(`${pattern}/package.json`, {
      cwd: projectDir,
      exclude: name => name === 'node_modules'
    })
  )
  return [root, ...members.map(file => requiredManifest(join(projectDir, dirname(file))))]
}

interface RootSpecifiers {
  production: string[]
  dev: string[]
}

/**
 * Lists a manifest's dependencies as the lockfile specifiers Yarn Classic asks for.
 *
 * Yarn keeps a name listed in several blocks only in the first of
 * optionalDependencies, dependencies and devDependencies, under the first range
 * that is not `''` or `*` (yarn 1.22.22 cleanDependencies). Spreading the blocks
 * let `dependencies` win over the optional range yarn.lock records, and kept a
 * `*` in `dependencies` that Yarn replaces with the dev range: either way the
 * production root missed its lockfile entry and `--no-dev` dropped the package.
 * @param {PackageDeps} manifest The manifest.
 * @returns {RootSpecifiers} One `name@range` per dependency, by install kind.
 */
function rootSpecifiers(manifest: PackageDeps): RootSpecifiers {
  const blocks = [manifest.optionalDependencies, manifest.dependencies, manifest.devDependencies]
  const ranges = blocks.flatMap(block => Object.entries(block ?? {}))
  const chosen = new Map<string, string>()
  for (const [name, range] of ranges) {
    if (!chosen.has(name) && range !== '' && range !== '*') chosen.set(name, range)
  }
  const result: RootSpecifiers = { production: [], dev: [] }
  const seen = new Set<string>()
  blocks.forEach((block, index) => {
    for (const [name, range] of Object.entries(block ?? {})) {
      if (seen.has(name)) continue
      seen.add(name)
      result[index < 2 ? 'production' : 'dev'].push(`${name}@${chosen.get(name) ?? range}`)
    }
  })
  return result
}

/**
 * Tells whether Yarn Classic would link a locked package as a peer.
 *
 * Yarn adds the peer as a real dependency only when its version satisfies the
 * peer range (yarn 1.22.22 package-linker `_satisfiesPeerDependency`). Matching
 * the name alone promoted an incompatible dev copy, such as react 17 for a
 * `^18` peer, into the production install set.
 * ponytail: semver's includePrerelease stands in for yarn's satisfiesWithPrereleases,
 * which also makes an explicit `<2.0.0` exclude 2.0.0 prereleases.
 * @param {LockNode | undefined} node The locked entry a dev root resolves to.
 * @param {unknown} range The declared peer range; manifests are not validated.
 * @returns {boolean} True when the entry would be linked as the peer.
 */
function linksAsPeer(node: LockNode | undefined, range: unknown): boolean {
  if (typeof node === 'undefined') return false
  const version = node.id.slice(node.id.lastIndexOf('@') + 1)
  return (
    range === '*' ||
    (typeof range === 'string' &&
      semver.satisfies(version, range, { loose: true, includePrerelease: true }))
  )
}

/**
 * Walks a Yarn Classic lockfile from the root and every workspace member, as
 * `yarn install --production` does.
 *
 * Yarn also installs a dev dependency that a production package names as a peer,
 * when its version satisfies the peer range. Peers are not in yarn.lock, so this
 * sees only those of installed packages.
 * @param {string} content The raw string content of the yarn.lock file.
 * @param {string} projectDir Directory holding the root package.json.
 * @param {Package[]} packages Packages with whatever peers are known so far.
 * @returns {InstallSets} What production and dev installs bring in.
 * @throws {Error} If the root's or a workspace member's package.json is unusable;
 * skipping it would remove what only that manifest needs, or nothing at all.
 */
export function yarnClassicInstallSets(
  content: string,
  projectDir: string,
  packages: Package[]
): InstallSets {
  const nodes = classicNodes(content)
  const roots = projectManifests(projectDir).map(rootSpecifiers)
  const productionRoots = roots.flatMap(({ production }) => production)
  const devRoots = roots.flatMap(({ dev }) => dev)

  const peers = new Map(packages.map(pkg => [`${pkg.name}@${pkg.version}`, pkg.peerDependencies]))
  for (const node of nodes.values()) {
    for (const [peer, range] of Object.entries(peers.get(node.id) ?? {})) {
      node.deps.push(
        ...devRoots.filter(
          root => root.startsWith(`${peer}@`) && linksAsPeer(nodes.get(root), range)
        )
      )
    }
  }

  return { production: reach(productionRoots, nodes), dev: reach(devRoots, nodes) }
}
