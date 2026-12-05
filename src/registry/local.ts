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
 * Reads a package manifest from the local node_modules directory.
 *
 * Only a JSON object counts: `[]` or `"x"` passed the version check, so the
 * package was marked as having metadata and offline left it out of the
 * failures although nothing had established its constraints.
 * @param {string} name The package's installed name.
 * @param {string} projectDir The root project directory.
 * @returns {PackageManifest | null} The manifest, or null if missing or not an object.
 */
function readLocalManifest(name: string, projectDir: string): PackageManifest | null {
  try {
    const pkgPath = join(projectDir, 'node_modules', name, 'package.json')
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Resolves engine and peer dependency data from local node_modules.
 *
 * node_modules holds a single hoisted copy per package name, while a lockfile
 * may list several versions of that name. The manifest is only applied when its
 * version matches, so a hoisted copy never lends its constraints to a
 * different version of the same package. An aliased package is read from the
 * directory it is installed under, which is the alias and not its real name.
 * String and array constraint fields are converted (see readConstraints). A
 * manifest with a field that cannot be read is ignored like an unreadable one,
 * so offline reports the package as having no metadata unless the lockfile or
 * the cache vouches for it.
 * @param {Package[]} packages List of packages to resolve.
 * @param {string} projectDir The root project directory.
 * @returns {Package[]} Packages enriched with local manifest data.
 */
export function resolveLocal(packages: Package[], projectDir: string): Package[] {
  return packages.map(pkg => {
    const manifest = readLocalManifest(pkg.alias ?? pkg.name, projectDir)
    if (manifest === null) return pkg
    if (typeof manifest.version === 'string' && manifest.version !== pkg.version) return pkg
    const read = readConstraints(manifest)
    if (read.kind === 'unusable') return pkg
    return { ...pkg, ...read.fields, hasMetadata: true }
  })
}
