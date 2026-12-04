import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { isRecord } from '../guards.ts'
import type { DetectedLockfile, PackageDeps } from '../types.ts'

const HEADER_LENGTH = 512

/**
 * A project's package.json, as far as reading it got. One field per outcome:
 * a `deps` and an `error` that were each nullable also allowed both and neither,
 * and the cast that filled `deps` let `null` pass for a missing file.
 */
type ProjectManifest =
  | { kind: 'found'; deps: PackageDeps }
  | { kind: 'missing' }
  /** It exists, but could not be read, parsed, or used */
  | { kind: 'unusable'; error: string }

const DEPENDENCY_BLOCKS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const

/**
 * Reads the project's package.json once, for every stage that needs it.
 *
 * A missing file is ordinary, since a lockfile can be analysed on its own. An
 * unusable one is reported, because ignoring it silently switched off --no-dev
 * and peer detection. The parsed file is checked, not cast: `[]` passed for a
 * manifest without dependencies, so --no-dev kept every package, and a string
 * `devDependencies` named no dev package.
 * @param {string} projectDir Directory containing package.json.
 * @returns {ProjectManifest} The parsed manifest, or why it could not be read.
 */
export function readProjectManifest(projectDir: string): ProjectManifest {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8'))
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unusable', error: (err as Error).message }
  }
  if (!isRecord(parsed)) return { kind: 'unusable', error: 'not a JSON object' }
  const deps: PackageDeps = { workspaces: parsed.workspaces }
  for (const field of DEPENDENCY_BLOCKS) {
    const block = parsed[field]
    if (typeof block === 'undefined') continue
    if (!isRecord(block)) return { kind: 'unusable', error: `"${field}" is not an object` }
    deps[field] = block
  }
  return { kind: 'found', deps }
}

/**
 * Reads a package.json the `--no-dev` filter cannot do without.
 *
 * A Yarn Classic member's used to be skipped without a word: its production
 * dependencies stopped being roots, so what only they need looked dev-only and
 * `--no-dev` removed it. The root's read as `{}`: the CLI checks it before the
 * registry pass, but the filter reads it again afterwards, and one removed in
 * between made no package dev-only, passing the whole lockfile off as production.
 * @param {string} dir Directory holding the package.json.
 * @returns {PackageDeps} The parsed manifest.
 * @throws {Error} If the package.json is missing or unusable.
 */
export function requiredManifest(dir: string): PackageDeps {
  const manifest = readProjectManifest(dir)
  if (manifest.kind === 'found') return manifest.deps
  const reason = manifest.kind === 'unusable' ? `: ${manifest.error}` : ''
  throw new Error(`--no-dev needs a readable package.json in ${dir}${reason}`)
}

/**
 * Checks if a yarn.lock file is a Yarn Berry (v2+) lockfile.
 * Only the header counts: the marker can appear later in a classic lockfile.
 * @param {string} lockfilePath Path to the yarn.lock file.
 * @returns {boolean} True if the lockfile is Yarn Berry format.
 */
export function isYarnBerry(lockfilePath: string): boolean {
  try {
    return readFileSync(lockfilePath, 'utf8').slice(0, HEADER_LENGTH).includes('__metadata:')
  } catch {
    return false
  }
}

// npm reads npm-shrinkwrap.json and ignores package-lock.json when both exist.
const LOCKFILE_NAMES = ['npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']

/**
 * Tells a lockfile's format from its file name.
 *
 * Auto-detection and an explicit path both map names here: written twice, the
 * mappings could disagree, as when npm-shrinkwrap.json was accepted by neither.
 * @param {string} path Path to the lockfile.
 * @returns {DetectedLockfile | null} The lockfile info, or null for an unknown name.
 */
export function lockfileAt(path: string): DetectedLockfile | null {
  switch (basename(path)) {
    case 'npm-shrinkwrap.json':
    case 'package-lock.json':
      return { path, type: 'npm' }
    case 'pnpm-lock.yaml':
      return { path, type: 'pnpm' }
    case 'yarn.lock':
      return { path, type: isYarnBerry(path) ? 'yarn-berry' : 'yarn-classic' }
    default:
      return null
  }
}

/**
 * Detects the lockfile type in a directory.
 * Tries names in npm's order of precedence: a project locked with a shrinkwrap
 * was reported as having no lockfile, or analysed from the package-lock.json
 * that npm ignores.
 * @param {string} dir The directory to search for a lockfile.
 * @returns {DetectedLockfile | null} Detected lockfile info or null if not found.
 */
export function detectLockfile(dir: string): DetectedLockfile | null {
  const name = LOCKFILE_NAMES.find(file => existsSync(join(dir, file)))
  return typeof name === 'undefined' ? null : lockfileAt(join(dir, name))
}
