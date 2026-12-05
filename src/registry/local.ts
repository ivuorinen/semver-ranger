import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, readConstraints } from '../guards.ts'
import type { Package } from '../types.ts'

/** An installed package.json; nothing in it is checked until resolveLocal reads it */
interface PackageManifest {
  version?: unknown
  engines?: unknown
  peerDependencies?: unknown
}

/**
 * An installed package.json, as far as reading it got. A missing file is
 * ordinary: node_modules need not be installed, and nested copies are not read.
 */
type LocalManifest =
  | { kind: 'found'; manifest: PackageManifest }
  | { kind: 'missing' }
  /** It exists, but could not be read, parsed, or used */
  | { kind: 'unusable'; error: string }

/** An installed package.json that resolveLocal left out, and why */
export interface IgnoredManifest {
  /** Its path from the project directory */
  file: string
  error: string
}

/**
 * Reads a package manifest from the local node_modules directory.
 *
 * Only a JSON object counts: `[]` or `"x"` passed the version check, so the
 * package was marked as having metadata and offline left it out of the
 * failures although nothing had established its constraints. One that exists
 * but cannot be used is told apart from a missing one, because it used to be
 * left out without a word, as if the package were not installed.
 * @param {string} file The manifest's path from the project directory.
 * @param {string} projectDir The root project directory.
 * @returns {LocalManifest} The manifest, or why there is none to use.
 */
function readLocalManifest(file: string, projectDir: string): LocalManifest {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(projectDir, file), 'utf8'))
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unusable', error: (err as Error).message }
  }
  return isRecord(parsed)
    ? { kind: 'found', manifest: parsed }
    : { kind: 'unusable', error: 'not a JSON object' }
}

/**
 * Resolves engine and peer dependency data from local node_modules.
 *
 * node_modules holds a single hoisted copy per package name, while a lockfile
 * may list several versions of that name. The manifest is only applied when its
 * version matches, so a hoisted copy never lends its constraints to a
 * different version of the same package. An aliased package is read from the
 * directory it is installed under, which is the alias and not its real name.
 * String and array constraint fields are converted (see readConstraints).
 *
 * A manifest that cannot be used, or has a constraint field that cannot be
 * read, is left out and returned with the reason, once however many entries
 * read it. Left out silently, its package was reported offline only as having
 * no metadata, and online the registry answer replaced it without a word.
 * @param {Package[]} packages List of packages to resolve.
 * @param {string} projectDir The root project directory.
 * @returns {{packages: Package[], ignored: IgnoredManifest[]}} Packages enriched
 * with local manifest data, and the manifests left out.
 */
export function resolveLocal(
  packages: Package[],
  projectDir: string
): { packages: Package[]; ignored: IgnoredManifest[] } {
  const ignored = new Map<string, string>()
  const resolved = packages.map((pkg): Package => {
    const file = join('node_modules', pkg.alias ?? pkg.name, 'package.json')
    const local = readLocalManifest(file, projectDir)
    if (local.kind === 'missing') return pkg
    if (local.kind === 'unusable') {
      ignored.set(file, local.error)
      return pkg
    }
    const { manifest } = local
    if (typeof manifest.version === 'string' && manifest.version !== pkg.version) return pkg
    const read = readConstraints(manifest)
    if (read.kind === 'unusable') {
      ignored.set(file, read.error)
      return pkg
    }
    return { ...pkg, ...read.fields, hasMetadata: true }
  })
  return { packages: resolved, ignored: Array.from(ignored, ([file, error]) => ({ file, error })) }
}
