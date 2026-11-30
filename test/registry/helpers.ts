import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

// Keep the developer's npm configuration, registry cache and any project .npmrc
// out of these tests. npm reads its variables in any case, and sets some itself
// when it runs the test script. Importing this module applies all of it, and each
// test file runs in a process of its own.
export const USERCONFIG_ENV = 'npm_config_userconfig'
export const GLOBALCONFIG_ENV = 'npm_config_globalconfig'
export const PREFIX_ENV = 'npm_config_prefix'
for (const name of Object.keys(process.env)) {
  if (name.toLowerCase().startsWith('npm_config_')) delete process.env[name]
}
process.env[USERCONFIG_ENV] = '/nonexistent/.npmrc'
process.env[GLOBALCONFIG_ENV] = '/nonexistent/npmrc'
const cacheRoot = mkdtempSync(join(tmpdir(), 'semver-ranger-client-'))
process.env.XDG_CACHE_HOME = cacheRoot
// The cache directory holds no .npmrc, so it doubles as a bare project.
export const online = { offline: false, projectDir: cacheRoot }
export const offline = { offline: true, projectDir: cacheRoot }

after(() => {
  rmSync(cacheRoot, { recursive: true, force: true })
})

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/**
 * Formats failures as the CLI's warning does, so expectations stay exact and
 * readable while each field still has to be right for a label to match.
 * @param {{name: string, version: string, reason: string}[]} failures Failures to format.
 * @returns {string[]} One `name@version (reason)` per failure.
 */
export function labels(failures: { name: string; version: string; reason: string }[]): string[] {
  return failures.map(({ name, version, reason }) => `${name}@${version} (${reason})`)
}

/**
 * Returns a mock fetch that serves `manifest` for version requests
 * and `latest` for /latest requests.
 * @param {Record<string, unknown>} manifest Data served for version requests.
 * @param {Record<string, unknown>} latest Data served for /latest requests.
 * @returns {FetchFn} Mock fetch function.
 */
export function makeDualFetch(
  manifest: Record<string, unknown>,
  latest: Record<string, unknown>
): FetchFn {
  return async input => {
    const url = String(input)
    if (url.includes('/latest')) {
      return { ok: true, json: async () => latest } as unknown as Response
    }
    return { ok: true, json: async () => manifest } as unknown as Response
  }
}

/**
 * Returns a mock fetch that always fails (ok: false).
 * @param {Function} [onCall] Called on every request, so a test can count them.
 * @returns {FetchFn} Mock fetch function that always returns ok: false.
 */
export function makeFailFetch(onCall?: () => void): FetchFn {
  return async () => {
    onCall?.()
    return { ok: false, json: async () => ({}) } as unknown as Response
  }
}
