import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Package } from '../types.ts'
import { getVersionData, setVersionData, getLatestData, setLatestData } from '../cache/index.ts'
import { isRecord, readConstraints } from '../guards.ts'

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
// npm exports a non-default `registry` to the processes it starts, but never
// keys beginning with `@`, so per-scope settings have to be read from .npmrc.
const NPMRC_REGISTRY = /^\s*(@[^:\s]+:registry|registry)\s*=\s*["']?([^"'\s]+)/u
// CONCURRENCY is per-package; each package triggers 2 parallel fetches
// (fetchManifest + fetchLatest), so actual max requests = CONCURRENCY * 2.
// Set to 4 so we stay within ~8 total concurrent network requests.
const CONCURRENCY = 4
// Node's fetch has no default request timeout; without one a stalled socket
// hangs the whole run behind a spinner that never stops.
const REQUEST_TIMEOUT_MS = 10_000
// Two rounds of CONCURRENCY packages whose every request timed out: a registry
// that never answers costs 10 s per round.
const MAX_STALLED_PACKAGES = 2 * CONCURRENCY

type Registries = ReadonlyMap<string, string>

interface OnlineOptions {
  /**
   * Directory holding the project's .npmrc. Required: a caller that forgot it
   * would silently read the working directory's .npmrc instead.
   */
  projectDir: string
  /**
   * `cached` counts packages answered wholly from the cache. It counted lookups,
   * two per package, beside a package count, so a warm run showed `5/5 (10 cached)`.
   */
  onProgress?: (completed: number, total: number, cached: number) => void
}

/** A version's constraints once the cache has kept only the fields that are objects */
type Constraints = Pick<Package, 'engines' | 'peerDependencies'>
/** The latest release's version and constraints, as the cache stores and serves them */
type LatestManifest = NonNullable<Package['latest']>

/** What a lookup asked for: one installed version, or the latest release */
type Lookup =
  { lookup: 'installed'; name: string; version: string } | { lookup: 'latest'; name: string }

/**
 * A lookup whose constraints are unknown. Structured so JSON readers need no
 * parser: the `name@version (reason)` strings it replaced had to be split on an
 * `@` that scoped names also contain. `lookup` names the request: a version of
 * `latest` used to mark the latest-release lookup, and a file package whose
 * lockfile version reads `latest` was taken for one.
 */
export type Failure = Lookup & { reason: string }

/**
 * The requests one package sent and how many timed out. Kept per package rather
 * than run-wide: lookups overlap, so a run-wide counter cannot say which
 * package's requests stalled.
 */
interface Tally {
  sent: number
  timedOut: number
}

interface LookupContext {
  registries: Registries
  /** Packages whose version and latest data both came from the cache */
  cached: number
  /** Requests that returned a non-ok status, timed out, or threw */
  failures: Failure[]
  /**
   * The /latest request for each cache key, kept for the run. Versions of one
   * package are looked up side by side before any has filled the cache, so each
   * requested /latest and a failure was reported once per version.
   */
  latestRequests: Map<string, Promise<LatestManifest | null>>
}

/** A pass that asked the registry, with the cache in front of it */
interface OnlineResult {
  mode: 'online'
  packages: Package[]
  /** What failed and why */
  failures: Failure[]
  /** Packages not looked up because the registry stopped responding */
  skipped: Package[]
}

/** A pass that read the cache alone */
interface OfflineResult {
  mode: 'offline'
  packages: Package[]
  /** What nothing could vouch for, and why */
  failures: Failure[]
  /**
   * Registry packages with no cached latest data. The latest ranges leave them
   * out, which went unreported and looked complete. Listed rather than counted,
   * so a later filter can drop the ones it removes.
   */
  latestUncached: Package[]
}

/**
 * What a registry pass found. Each mode carries only the list it can fill: one
 * shape for both returned `skipped: []` offline and `latestUncached: []` online,
 * so an empty list could mean "none" or "never looked".
 */
export type RegistryResult = OnlineResult | OfflineResult

/**
 * Reads an npm setting from the environment the way npm does: the variable name
 * in any case, empty values ignored, and the last match winning.
 * @param {string} key The setting's name in lower case.
 * @returns {string | undefined} The value, if one is set.
 */
function npmConfigEnv(key: string): string | undefined {
  return Object.entries(process.env).findLast(
    ([name, value]) => name.toLowerCase() === `npm_config_${key}` && value !== ''
  )?.[1]
}

// npm's own pattern (@npmcli/config env-replace): `${NAME}`, or `${NAME?}` for an
// empty string when unset; an odd run of backslashes before the `$` escapes it.
const ENV_REFERENCE = /(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/gu

/**
 * Expands the environment references in an .npmrc setting as npm 11 does: an
 * unset `${NAME}` stays as written.
 *
 * A setting such as `@corp:registry=${CORP_REGISTRY}` was used as written, so
 * every lookup for the scope failed though the variable held a valid URL.
 * @param {string} text The key or value as written.
 * @returns {string} The text with its references replaced.
 */
function expandEnv(text: string): string {
  return text.replace(
    ENV_REFERENCE,
    (whole, escapes: string, name: string, optional: string | undefined) => {
      if (escapes.length % 2 === 1) return whole.slice((escapes.length + 1) / 2)
      const fallback = optional === '?' ? '' : `\${${name}}`
      return escapes.slice(escapes.length / 2) + (process.env[name] ?? fallback)
    }
  )
}

/**
 * Locates npm's global npmrc as npm does: `globalconfig`, else `etc/npmrc` under
 * the prefix, which defaults to the directory above the Node binary's (the
 * binary's own on Windows).
 *
 * A scope configured only there, as `npm config set --global` writes it, was
 * looked up on the default registry, which disclosed its package names.
 * ponytail: no DESTDIR and no `prefix=` read from a user or project .npmrc.
 * @returns {string} The global npmrc path.
 */
function globalConfigPath(): string {
  const configured = npmConfigEnv('globalconfig')
  if (typeof configured !== 'undefined') return configured
  const binDir = dirname(process.execPath)
  const prefix =
    npmConfigEnv('prefix') ??
    process.env.PREFIX ??
    (process.platform === 'win32' ? binDir : dirname(binDir))
  return join(prefix, 'etc', 'npmrc')
}

/**
 * Reads registry settings from the global, the user's and the project's .npmrc.
 *
 * Without this, private scopes were looked up on the default registry, which
 * disclosed internal package names to it.
 * @param {string} projectDir Directory holding the project's .npmrc.
 * @returns {Registries} Settings by key; the project's file overrides the user's,
 * which overrides the global one.
 * @throws {Error} When a .npmrc exists but cannot be read. Skipping it, as for a
 * missing file, sent private scoped names to the default registry unannounced.
 */
export function readRegistries(projectDir: string): Registries {
  const found = new Map<string, string>()
  const userConfig = npmConfigEnv('userconfig') ?? join(homedir(), '.npmrc')
  for (const file of [globalConfigPath(), userConfig, join(projectDir, '.npmrc')]) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new Error(`cannot read ${file}: ${(err as Error).message}`, { cause: err })
    }
    for (const line of text.split('\n')) {
      const [, key, url] = NPMRC_REGISTRY.exec(line) ?? []
      if (typeof key !== 'undefined' && typeof url !== 'undefined') {
        found.set(expandEnv(key), expandEnv(url))
      }
    }
  }
  return found
}

/**
 * Resolves the registry base URL for a package, honouring npm's precedence:
 * a per-scope setting, then the environment, then .npmrc, then the default.
 * @param {string} name The package name (possibly scoped).
 * @param {Registries} registries Settings from readRegistries. Required, as a
 * default of none would silently send private scopes to the default registry.
 * @returns {string} Registry base URL without a trailing slash.
 */
export function registryFor(name: string, registries: Registries): string {
  const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : ''
  const url =
    registries.get(`${scope}:registry`) ??
    npmConfigEnv('registry') ??
    registries.get('registry') ??
    DEFAULT_REGISTRY
  return url.replace(/\/+$/u, '')
}

/**
 * Prefixes cache keys for anything other than the public registry.
 *
 * Two registries can publish different packages at the same coordinates, and
 * version entries never expire. The public registry stays unprefixed so
 * existing caches remain valid.
 * @param {string} name The package name.
 * @param {Registries} registries Settings from readRegistries.
 * @returns {string} The prefix for this package's cache keys.
 */
function cachePrefix(name: string, registries: Registries): string {
  const registry = registryFor(name, registries)
  return registry === DEFAULT_REGISTRY ? '' : `${registry}|`
}

/**
 * A registry document as it arrived. Its fields are whatever the registry sent,
 * so they are `unknown` until fetchLatest checks the version and the cache keeps
 * only the constraint fields that are objects.
 */
interface RegistryManifest {
  version?: unknown
  engines?: unknown
  peerDependencies?: unknown
}

/**
 * Encodes a package name for use in npm registry URLs.
 *
 * Names come from the lockfile, so everything is encoded; only the leading `@`
 * of a scope stays literal, as registries expect.
 * @param {string} name The package name (possibly scoped).
 * @returns {string} URL-encoded package name.
 */
function encodeName(name: string): string {
  return encodeURIComponent(name).replace(/^%40/u, '@')
}

/**
 * Names why a request threw. Every such failure used to read "network error",
 * which hid a proxy's HTML login page, a refused connection, an unknown host,
 * an intercepted certificate and a broken .npmrc URL behind one label.
 * @param {unknown} err What fetch or the JSON parse threw.
 * @returns {string} `timeout`, `malformed response`, or `network error: <code>`.
 */
function thrownReason(err: unknown): string {
  // fetch and res.json() reject only with Error subclasses, DOMException included.
  const { name, message, cause } = err as Error
  if (name === 'TimeoutError') return 'timeout'
  if (err instanceof SyntaxError) return 'malformed response'
  // fetch wraps the system error, so its own message is only "fetch failed".
  const { code } = (cause ?? {}) as { code?: unknown }
  return `network error: ${typeof code === 'string' ? code : message}`
}

/**
 * Requests one document from the registry, recording why it failed if it did.
 * Counts the request in the package's tally, so the stall breaker compares
 * timeouts with what that package actually sent rather than two per package.
 * @param {Lookup} target The package and which document of it to request.
 * @param {LookupContext} context Shared state for this run.
 * @param {Tally} tally The requesting package's counts.
 * @returns {Promise<RegistryManifest | null>} The document, or null on failure.
 */
async function fetchDocument(
  target: Lookup,
  context: LookupContext,
  tally: Tally
): Promise<RegistryManifest | null> {
  const fail = (reason: string): null => {
    context.failures.push({ ...target, reason })
    return null
  }
  try {
    const { name } = target
    const registry = registryFor(name, context.registries)
    const tag = target.lookup === 'latest' ? 'latest' : target.version
    const url = `${registry}/${encodeName(name)}/${encodeURIComponent(tag)}`
    tally.sent++
    const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (!res.ok) return fail(`HTTP ${res.status}`)
    const data: unknown = await res.json()
    if (!isRecord(data)) return fail('malformed response')
    return data
  } catch (err: unknown) {
    const reason = thrownReason(err)
    if (reason === 'timeout') tally.timedOut++
    return fail(reason)
  }
}

/**
 * Fetches manifest data for a specific package version from the registry and
 * caches it. The caller has already found no cache entry.
 *
 * String and array constraint fields are converted (see readConstraints). A
 * field that cannot be read fails the lookup with the reason, so the package is
 * reported instead of analysed without its constraints.
 * @param {Package} pkg The package to look up.
 * @param {string} cacheKey Where the manifest is cached.
 * @param {LookupContext} context Shared state for this run.
 * @param {Tally} tally The package's request counts.
 * @returns {Promise<Constraints | null>} Manifest data or null on failure.
 */
async function fetchManifest(
  pkg: Package,
  cacheKey: string,
  context: LookupContext,
  tally: Tally
): Promise<Constraints | null> {
  const target = { lookup: 'installed', name: pkg.name, version: pkg.version } as const
  const data = await fetchDocument(target, context, tally)
  if (data === null) return null
  const read = readConstraints(data)
  if (read.kind === 'unusable') {
    context.failures.push({ ...target, reason: read.error })
    return null
  }
  return setVersionData(cacheKey, read.fields)
}

/**
 * Fetches the latest version manifest for a package from the registry and
 * caches it. Called through fetchLatestOnce. Constraint fields are read as in
 * fetchManifest.
 * @param {string} name The package name.
 * @param {string} cacheKey Where the latest manifest is cached.
 * @param {LookupContext} context Shared state for this run.
 * @param {Tally} tally The counts of the package that started the request.
 * @returns {Promise<LatestManifest | null>} Latest manifest or null.
 */
async function fetchLatest(
  name: string,
  cacheKey: string,
  context: LookupContext,
  tally: Tally
): Promise<LatestManifest | null> {
  const data = await fetchDocument({ lookup: 'latest', name }, context, tally)
  if (data === null) return null
  if (typeof data.version !== 'string' || data.version === '') {
    context.failures.push({ lookup: 'latest', name, reason: 'no version in response' })
    return null
  }
  const read = readConstraints(data)
  if (read.kind === 'unusable') {
    context.failures.push({ lookup: 'latest', name, reason: read.error })
    return null
  }
  return setLatestData(cacheKey, { version: data.version, ...read.fields })
}

/**
 * Starts a package's /latest request, or joins the one already made this run.
 *
 * Versions of one name are looked up side by side before any has filled the
 * cache, so each sent its own request and reported its own copy of a failure.
 * A failed request is not retried for later versions either. A package that
 * joins sends nothing, so its tally stays as it was.
 * @param {string} name The package name.
 * @param {string} cacheKey Where the latest manifest is cached.
 * @param {LookupContext} context Shared state for this run.
 * @param {Tally} tally The calling package's request counts.
 * @returns {Promise<LatestManifest | null>} Latest manifest or null.
 */
async function fetchLatestOnce(
  name: string,
  cacheKey: string,
  context: LookupContext,
  tally: Tally
): Promise<LatestManifest | null> {
  let request = context.latestRequests.get(cacheKey)
  if (typeof request === 'undefined') {
    request = fetchLatest(name, cacheKey, context, tally)
    context.latestRequests.set(cacheKey, request)
  }
  return await request
}

/**
 * Tells whether a package has no registry release, recording it when nothing
 * vouches for its constraints.
 *
 * Both modes share it: offline once applied a public package's cache entries
 * to a workspace member of the same name and version.
 * @param {Package} pkg The package to check.
 * @param {Failure[]} failures Receives the package when its constraints are unknown.
 * @returns {boolean} True when the registry and its cache must be left alone.
 */
function isUnpublished(pkg: Package, failures: Failure[]): boolean {
  if (pkg.unpublished !== true) return false
  // With no registry to ask, an uninstalled package's constraints are unknown.
  if (pkg.hasMetadata !== true) {
    failures.push({
      lookup: 'installed',
      name: pkg.name,
      version: pkg.version,
      reason: 'not from a registry'
    })
  }
  return true
}

/**
 * Looks one package up in the cache and, for whatever is missing, the registry.
 *
 * A package counts as cached only when both its lookups are cache hits. Counting
 * each hit put up to twice the package count beside the progress figure.
 * @param {Package} pkg The package to look up.
 * @param {LookupContext} context Shared state for this run.
 * @returns {Promise<{resolved: Package, tally: Tally}>} The enriched package and
 * the requests it sent.
 */
async function processPackage(
  pkg: Package,
  context: LookupContext
): Promise<{ resolved: Package; tally: Tally }> {
  const tally: Tally = { sent: 0, timedOut: 0 }
  if (isUnpublished(pkg, context.failures)) return { resolved: pkg, tally }
  const latestKey = `${cachePrefix(pkg.name, context.registries)}${pkg.name}`
  const versionKey = `${latestKey}@${pkg.version}`
  const cachedCurrent = getVersionData(versionKey)
  const cachedLatest = getLatestData(latestKey)
  if (cachedCurrent !== null && cachedLatest !== null) context.cached++
  const [current, latest] = await Promise.all([
    cachedCurrent ?? fetchManifest(pkg, versionKey, context, tally),
    cachedLatest ?? fetchLatestOnce(pkg.name, latestKey, context, tally)
  ])
  const resolved = {
    ...pkg,
    engines: current?.engines ?? pkg.engines,
    peerDependencies: current?.peerDependencies ?? pkg.peerDependencies,
    ...(latest !== null && { latest })
  }
  return { resolved, tally }
}

/**
 * Resolves packages from the cache alone, reporting those nothing can vouch for.
 *
 * With no lockfile metadata, matching manifest or cache entry, a package's
 * constraints are unknown rather than absent, and dropping them widens the range.
 * Latest entries expire, so missing ones are counted for the same reason.
 * @param {Package[]} packages The packages to resolve.
 * @param {string} projectDir Directory holding the project's .npmrc, which says
 * which registry, and so which cache entries, a scoped package belongs to.
 * @returns {OfflineResult} Enriched packages and the ones left unresolved.
 * @throws {Error} When a .npmrc exists but cannot be read (see readRegistries).
 */
export function resolveOffline(packages: Package[], projectDir: string): OfflineResult {
  const registries = readRegistries(projectDir)
  const failures: Failure[] = []
  const latestUncached: Package[] = []
  const resolved = packages.map(pkg => {
    if (isUnpublished(pkg, failures)) return pkg
    const prefix = cachePrefix(pkg.name, registries)
    const manifest = getVersionData(`${prefix}${pkg.name}@${pkg.version}`)
    const latest = getLatestData(`${prefix}${pkg.name}`)
    if (manifest === null && pkg.hasMetadata !== true) {
      failures.push({
        lookup: 'installed',
        name: pkg.name,
        version: pkg.version,
        reason: 'no metadata'
      })
    }
    if (latest === null) latestUncached.push(pkg)
    return {
      ...pkg,
      ...(typeof manifest?.engines !== 'undefined' && { engines: manifest.engines }),
      ...(typeof manifest?.peerDependencies !== 'undefined' && {
        peerDependencies: manifest.peerDependencies
      }),
      ...(latest !== null && { latest })
    }
  })
  return { mode: 'offline', packages: resolved, failures, latestUncached }
}

/**
 * Resolves packages against the npm registry, answering from the cache first.
 *
 * CONCURRENCY workers each take the next package as soon as their last one is
 * done. Lockstep batches let one slow response idle every other slot: against a
 * registry where one request in ten took 600 ms, 200 cold packages took 15.6 s
 * in batches and 7.7 s with workers.
 * ponytail: a worker holds both of a package's lookups, so one slow /latest
 * still idles that worker; a pool of individual requests would reach about 5 s.
 *
 * Stops handing out a registry's packages after MAX_STALLED_PACKAGES of them in a
 * row whose every request timed out: a filtered network otherwise costs 10 s per
 * round, over an hour for a large lockfile. A package that sends nothing, cached
 * or unpublished, neither counts nor resets. The count is kept per registry: one
 * count for the run let a dead scoped registry stop lookups at every other one,
 * so dev packages listed first could cost a `--no-dev` run the production
 * packages a responsive registry would have answered for.
 * ponytail: packages already started when the breaker trips still run to their
 * timeout, up to CONCURRENCY - 1 of them: one extra 10 s round on a dead
 * registry. Cancel their requests with a shared AbortController if that matters.
 * @param {Package[]} packages The packages to resolve.
 * @param {OnlineOptions} options Where the project's .npmrc is, and a progress callback.
 * @returns {Promise<OnlineResult>} Enriched packages plus what could not be resolved.
 * @throws {Error} When a .npmrc exists but cannot be read (see readRegistries).
 */
export async function resolveOnline(
  packages: Package[],
  options: OnlineOptions
): Promise<OnlineResult> {
  const registries = readRegistries(options.projectDir)
  const context: LookupContext = { registries, cached: 0, failures: [], latestRequests: new Map() }
  const result = [...packages]
  const queue = packages.entries()
  const lookedUp = new Set<number>()
  let completed = 0
  const stalled = new Map<string, number>()
  const stopped = new Set<string>()
  let failed = false

  const worker = async (): Promise<void> => {
    for (const [index, pkg] of queue) {
      if (failed) return
      try {
        const registry = registryFor(pkg.name, registries)
        if (stopped.has(registry)) continue
        lookedUp.add(index)
        const { resolved, tally } = await processPackage(pkg, context)
        result[index] = resolved
        if (tally.sent > 0) {
          const count = tally.timedOut === tally.sent ? (stalled.get(registry) ?? 0) + 1 : 0
          stalled.set(registry, count)
          if (count >= MAX_STALLED_PACKAGES) stopped.add(registry)
        }
      } catch (err: unknown) {
        // A bug in one lookup must not leave the other workers fetching.
        failed = true
        throw err
      }
      completed++
      options.onProgress?.(completed, packages.length, context.cached)
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))

  const skipped = packages.filter((_, index) => !lookedUp.has(index))
  return { mode: 'online', packages: result, failures: context.failures, skipped }
}
