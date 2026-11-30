import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after } from 'node:test'
import { filterDevPackages } from '../../src/graph/index.ts'
import type { LockfileType, Package } from '../../src/types.ts'

// node --test runs each test file in its own process, so every importing file
// gets its own directory and its own cleanup hook.
const root = mkdtempSync(join(tmpdir(), 'semver-ranger-graph-'))
let projects = 0

after(() => {
  rmSync(root, { recursive: true, force: true })
})

/**
 * Creates a project directory.
 * @param {Record<string, unknown>} files File contents by path; non-strings become JSON.
 * @returns {string} The project directory.
 */
export function project(files: Record<string, unknown> = {}): string {
  projects += 1
  const dir = join(root, String(projects))
  mkdirSync(dir)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return dir
}

/**
 * Turns `name@version` into a package.
 * @param {string} id The package identity.
 * @returns {Package} The package.
 */
export function pkg(id: string): Package {
  const at = id.lastIndexOf('@')
  return { name: id.slice(0, at), version: id.slice(at + 1) }
}

/**
 * Filters packages and reports which survive.
 * @param {string[]} ids Each package as `name@version`.
 * @param {string} content The lockfile.
 * @param {LockfileType} type The lockfile format.
 * @param {string} dir The project directory.
 * @returns {string[]} The surviving identities.
 */
export function kept(
  ids: string[],
  content: string,
  type: LockfileType,
  dir = project()
): string[] {
  return filterDevPackages(ids.map(pkg), dir, content, type).map(p => `${p.name}@${p.version}`)
}
