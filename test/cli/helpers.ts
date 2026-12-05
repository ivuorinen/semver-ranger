import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { RequestListener, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Failure } from '../../src/registry/client.ts'
import type { AnalysisTarget } from '../../src/types.ts'

export const CLI = join(dirname(fileURLToPath(import.meta.url)), '../../src/cli.ts')
export const USERCONFIG_ENV = 'npm_config_userconfig'
export const GLOBALCONFIG_ENV = 'npm_config_globalconfig'
export const REGISTRY_ENV = 'npm_config_registry'
const root = mkdtempSync(join(tmpdir(), 'semver-ranger-cli-'))
let projects = 0

export interface Run {
  code: number
  stdout: string
  stderr: string
}

/**
 * Creates a project directory holding the given files.
 * @param {Record<string, string>} files File contents by relative path.
 * @returns {string} The project directory.
 */
export function project(files: Record<string, string>): string {
  projects += 1
  const dir = join(root, String(projects))
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Serialises an npm v3 lockfile with the given package entries.
 * @param {Record<string, unknown>} packages Entries keyed by install path.
 * @returns {string} The lockfile text.
 */
export function lockfile(packages: Record<string, unknown>): string {
  return JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'root' }, ...packages } })
}

/**
 * Serialises a latest-data cache holding a fresh entry for each package.
 * @param {Record<string, object>} manifests Latest manifest by package name.
 * @returns {string} The latest-2.json text.
 */
export function cachedLatest(manifests: Record<string, object>): string {
  const entries = Object.entries(manifests).map(([name, data]) => [
    name,
    { data, cachedAt: Date.now() }
  ])
  return JSON.stringify(Object.fromEntries(entries))
}

export interface JsonReport {
  targets: AnalysisTarget[]
  unresolved: Failure[]
  registry: { mode: 'online'; skipped: number } | { mode: 'offline'; latestUncached: number }
}

/**
 * Reads the --json output.
 * @param {string} stdout The CLI's standard output.
 * @returns {JsonReport} The parsed report.
 */
export function parseJson(stdout: string): JsonReport {
  return JSON.parse(stdout) as JsonReport
}

/**
 * Runs the CLI in a child process, with the user's npm configuration kept out.
 *
 * A child killed by a signal or cut off at the output limit rejects: reported as
 * exit code 0, it passed any test asserting what the output does not contain.
 * @param {string} cwd Working directory.
 * @param {string[]} args Command-line arguments.
 * @param {Record<string, string>} env Extra environment variables.
 * @param {string[]} nodeArgs Flags for node itself, placed before the script.
 * @returns {Promise<Run>} The exit code and both output streams.
 */
export function run(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
  nodeArgs: string[] = []
): Promise<Run> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--no-warnings', ...nodeArgs, CLI, ...args],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          XDG_CACHE_HOME: join(cwd, '.cache'),
          [USERCONFIG_ENV]: join(cwd, 'no-such-npmrc'),
          [GLOBALCONFIG_ENV]: join(cwd, 'no-such-global-npmrc'),
          ...env
        }
      },
      (err, stdout, stderr) => {
        if (err === null) resolve({ code: 0, stdout, stderr })
        else if (typeof err.code === 'number') resolve({ code: err.code, stdout, stderr })
        else reject(err)
      }
    )
  })
}

/**
 * Builds a node flag that runs code in the child before the CLI loads.
 * @param {string} code The code to run.
 * @returns {string} The flag.
 */
export function preload(code: string): string {
  return `--import=data:text/javascript,${encodeURIComponent(code)}`
}

// Progress is only drawn on a terminal, which a piped child does not have.
export const TERMINAL = preload('process.stderr.isTTY = true; process.stderr.columns = 200')

/**
 * Starts a local registry stand-in.
 * @param {RequestListener} handler Handles each request.
 * @returns {Promise<{server: Server, url: string}>} The server and its base URL.
 */
export function serve(handler: RequestListener): Promise<{ server: Server; url: string }> {
  return new Promise(resolve => {
    const server = createServer(handler).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({ server, url: `http://127.0.0.1:${port}` })
    })
  })
}

/**
 * Runs a test body against a local registry stand-in.
 * @param {RequestListener} handler Handles each request.
 * @param {Function} body Receives the registry's base URL.
 * @returns {Promise<void>} Resolves once the body has finished and the server closed.
 */
export async function withRegistry(
  handler: RequestListener,
  body: (url: string) => Promise<void>
): Promise<void> {
  const { server, url } = await serve(handler)
  try {
    await body(url)
  } finally {
    server.close()
  }
}

export const found: RequestListener = (_req, res) => {
  res.end('{"version":"1.0.0"}')
}

export const notFound: RequestListener = (_req, res) => {
  res.statusCode = 404
  res.end('{}')
}

export const ONE_PACKAGE = lockfile({ 'node_modules/a': { version: '1.0.0' } })

/**
 * Runs `--json` on a one-package npm lockfile against a local registry stand-in.
 * @param {RequestListener} handler Handles each registry request.
 * @returns {Promise<Run>} The exit code and both output streams.
 */
export async function runOnePackage(handler: RequestListener): Promise<Run> {
  const { server, url } = await serve(handler)
  try {
    const dir = project({ 'package-lock.json': ONE_PACKAGE })
    return await run(dir, ['--json'], { [REGISTRY_ENV]: url })
  } finally {
    server.close()
  }
}

after(() => {
  rmSync(root, { recursive: true, force: true })
})
