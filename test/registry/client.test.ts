import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Package } from '../../src/types.ts'
import { labels, makeDualFetch, makeFailFetch, offlineDir, online } from './helpers.ts'

describe('registry client', () => {
  it('offline mode with an empty cache returns packages unchanged, without fetching', async () => {
    const { resolveOffline } = await import('../../src/registry/client.ts')
    const packages = [{ name: 'express', version: '4.18.2' }]
    let calls = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeFailFetch(() => (calls += 1))
    try {
      const { packages: result, latestUncached } = resolveOffline(packages, offlineDir)
      assert.deepStrictEqual(result, packages)
      assert.strictEqual(calls, 0)
      assert.deepStrictEqual(latestUncached, packages)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('encodeName: scoped package URL encodes the slash', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const urls: string[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (input: string | URL | Request) => {
      urls.push(String(input))
      return { ok: false, json: async () => ({}) } as unknown as Response
    }
    try {
      await resolveOnline([{ name: '@scope/pkg', version: '1.0.0' }], online)
      assert.ok(
        urls.some(u => u.includes('@scope%2Fpkg')),
        `expected encoded URL in: ${urls.join(', ')}`
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fetchManifest: cache miss + fetch ok → engines enriched', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeDualFetch({ engines: { node: '>=18' }, peerDependencies: {} }, {})
    try {
      const { packages: result } = await resolveOnline(
        [{ name: `test-manifest-ok-${Date.now()}`, version: '1.0.0' }],
        online
      )
      assert.strictEqual(result[0].engines?.node, '>=18')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fetchManifest: fetch !ok → engines not enriched', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeFailFetch()
    try {
      const { packages: result } = await resolveOnline(
        [{ name: `test-manifest-notok-${Date.now()}`, version: '1.0.0' }],
        online
      )
      assert.ok(typeof result[0].engines === 'undefined')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fetchManifest: fetch throws → no crash, package returned unchanged', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => {
      throw new Error('ECONNREFUSED')
    }
    try {
      const { packages: result } = await resolveOnline(
        [{ name: `test-manifest-throw-${Date.now()}`, version: '1.0.0' }],
        online
      )
      assert.strictEqual(result.length, 1)
      assert.ok(typeof result[0].engines === 'undefined')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fetchLatest: cache miss + fetch ok → latest set', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeDualFetch({}, { version: '5.0.0', engines: { node: '>=20' } })
    try {
      const { packages: result } = await resolveOnline(
        [{ name: `test-latest-ok-${Date.now()}`, version: '1.0.0' }],
        online
      )
      assert.strictEqual(result[0].latest?.version, '5.0.0')
      assert.strictEqual(result[0].latest?.engines?.node, '>=20')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fetchLatest: fetch !ok → latest undefined', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeFailFetch()
    try {
      const { packages: result } = await resolveOnline(
        [{ name: `test-latest-notok-${Date.now()}`, version: '1.0.0' }],
        online
      )
      assert.ok(typeof result[0].latest === 'undefined')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('uses cached manifest and latest data when both are cached', async () => {
    const { setVersionData, setLatestData } = await import('../../src/cache/index.ts')
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const name = `cached-${Date.now()}`
    setVersionData(`${name}@1.0.0`, { engines: { node: '>=18' }, peerDependencies: {} })
    setLatestData(name, { version: '2.0.0', engines: { node: '>=20' }, peerDependencies: {} })
    let calls = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeFailFetch(() => (calls += 1))
    try {
      const { packages: result } = await resolveOnline([{ name, version: '1.0.0' }], online)
      assert.strictEqual(result[0].engines?.node, '>=18')
      assert.strictEqual(result[0].latest?.version, '2.0.0')
      assert.strictEqual(calls, 0, 'a cached lookup must not reach the network')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fetchLatest: missing version in response → latest undefined (Fix 6)', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeDualFetch({}, { engines: { node: '>=18' } })
    try {
      const { packages: result } = await resolveOnline(
        [{ name: `test-fix6-${Date.now()}`, version: '1.0.0' }],
        online
      )
      assert.ok(
        typeof result[0].latest === 'undefined',
        'latest should be undefined when version field is absent'
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  // Regression: an `engines` string or a `peerDependencies` array in a registry
  // manifest was dropped before it reached the cache, so the package was left
  // out of the ranges it constrains with nothing to say so.
  it('reads string and array constraint fields in registry manifests', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeDualFetch(
      { engines: 'node >= 0.4', peerDependencies: ['react@^16'] },
      { version: '2.0.0', engines: ['node >=0.8'] }
    )
    try {
      const { packages, failures } = await resolveOnline(
        [{ name: `test-legacy-fields-${Date.now()}`, version: '1.0.0' }],
        online
      )
      assert.deepStrictEqual(failures, [])
      assert.deepStrictEqual(packages[0].engines, { node: '>= 0.4' })
      assert.deepStrictEqual(packages[0].peerDependencies, { react: '^16' })
      assert.deepStrictEqual(packages[0].latest, { version: '2.0.0', engines: { node: '>=0.8' } })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fails a lookup whose constraint field cannot be read, naming why', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    const name = `test-unreadable-fields-${Date.now()}`
    globalThis.fetch = makeDualFetch(
      { engines: 7 },
      { version: '2.0.0', peerDependencies: ['>=16'] }
    )
    try {
      const { packages, failures } = await resolveOnline([{ name, version: '1.0.0' }], online)
      assert.deepStrictEqual(labels(failures).toSorted(), [
        `${name}@1.0.0 ("engines" is not an object, a string or an array)`,
        `${name}@latest ("peerDependencies" entry ">=16" names nothing)`
      ])
      assert.strictEqual(typeof packages[0].engines, 'undefined')
      assert.strictEqual(typeof packages[0].latest, 'undefined')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  // Regression: --offline skipped the cache, so cached constraints went unused.
  it('offline mode enriches from cache instead of skipping', async () => {
    const { setVersionData, setLatestData } = await import('../../src/cache/index.ts')
    const { resolveOffline } = await import('../../src/registry/client.ts')
    const name = `offline-cache-${Date.now()}`
    setVersionData(`${name}@1.0.0`, {
      engines: { node: '>=16' },
      peerDependencies: { react: '>=17' }
    })
    setLatestData(name, {
      version: '3.0.0',
      engines: { node: '>=20' },
      peerDependencies: { react: '>=18' }
    })

    let fetchCalled = false
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => {
      fetchCalled = true
      return { ok: true, json: async () => ({}) } as unknown as Response
    }
    try {
      const { packages: result, failures } = resolveOffline(
        [{ name, version: '1.0.0' }],
        offlineDir
      )
      assert.strictEqual(fetchCalled, false, 'fetch must not be called in offline mode')
      assert.strictEqual(result[0].engines?.node, '>=16')
      assert.deepStrictEqual(result[0].peerDependencies, { react: '>=17' })
      assert.deepStrictEqual(result[0].latest, {
        version: '3.0.0',
        engines: { node: '>=20' },
        peerDependencies: { react: '>=18' }
      })
      assert.deepStrictEqual(failures, [], 'a cached manifest vouches for the package')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('processBatch: >CONCURRENCY packages are all returned', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeFailFetch()
    const ts = Date.now()
    const pkgs = Array.from({ length: 10 }, (_, i) => ({
      name: `test-batch-${i}-${ts}`,
      version: '1.0.0'
    }))
    try {
      const { packages: result } = await resolveOnline(pkgs, online)
      assert.strictEqual(result.length, 10)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('registry failure reporting', () => {
  // Regression: every failure returned null and was discarded, so a run with no
  // usable registry data still rendered a clean, over-permissive table.
  it('counts non-ok responses as failed lookups', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const original = globalThis.fetch
    globalThis.fetch = makeFailFetch() as typeof globalThis.fetch
    try {
      const { failures } = await resolveOnline([{ name: 'nope-pkg-xyz', version: '9.9.9' }], online)
      // one manifest lookup + one latest lookup
      assert.strictEqual(failures.length, 2)
    } finally {
      globalThis.fetch = original
    }
  })

  it('counts thrown requests as failed lookups', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const original = globalThis.fetch
    globalThis.fetch = (async () => {
      throw new Error('network down')
    }) as typeof globalThis.fetch
    try {
      const { failures } = await resolveOnline(
        [{ name: 'throws-pkg-xyz', version: '9.9.9' }],
        online
      )
      assert.strictEqual(failures.length, 2)
    } finally {
      globalThis.fetch = original
    }
  })

  it('reports zero failures offline when the lockfile vouches for a package', async () => {
    const { resolveOffline } = await import('../../src/registry/client.ts')
    const { failures } = resolveOffline(
      [{ name: 'anything', version: '1.0.0', hasMetadata: true }],
      offlineDir
    )
    assert.deepStrictEqual(failures, [])
  })

  // Regression: an unresolved package silently widened the range under --offline.
  it('reports a package nothing can vouch for offline', async () => {
    const { resolveOffline } = await import('../../src/registry/client.ts')
    const { failures } = resolveOffline([{ name: 'anything', version: '1.0.0' }], offlineDir)
    assert.deepStrictEqual(labels(failures), ['anything@1.0.0 (no metadata)'])
  })

  // Regression: offline applied a public package's cache entries to a workspace
  // member of the same name and version, and invented a latest release for it.
  it('leaves unpublished packages alone offline despite colliding cache entries', async () => {
    const { setVersionData, setLatestData } = await import('../../src/cache/index.ts')
    const { resolveOffline } = await import('../../src/registry/client.ts')
    const name = `utils-${Date.now()}`
    setVersionData(`${name}@1.0.0`, { engines: { node: '>=0.8' } })
    setLatestData(name, { version: '9.9.9', engines: { node: '>=4' } })
    const member: Package = {
      name,
      version: '1.0.0',
      unpublished: true,
      hasMetadata: true,
      engines: { node: '>=20' }
    }
    const fromGit: Package = { name: `git-${name}`, version: '1.0.0', unpublished: true }
    const result = resolveOffline([member, fromGit], offlineDir)
    assert.deepStrictEqual(result.packages, [member, fromGit])
    assert.deepStrictEqual(labels(result.failures), [`git-${name}@1.0.0 (not from a registry)`])
    assert.deepStrictEqual(result.latestUncached, [], 'no latest release exists to be cached')
  })

  it('names each failed lookup with its reason', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const original = globalThis.fetch
    globalThis.fetch = (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch
    try {
      const { failures } = await resolveOnline([{ name: 'named-pkg', version: '1.0.0' }], online)
      assert.deepStrictEqual(labels(failures).toSorted(), [
        'named-pkg@1.0.0 (HTTP 404)',
        'named-pkg@latest (HTTP 404)'
      ])
    } finally {
      globalThis.fetch = original
    }
  })

  // Regression: failures were `name@version (reason)` strings, so a reader had to
  // split them on an `@` that scoped names also hold.
  it('reports a failure as separate lookup, name, version and reason fields', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const original = globalThis.fetch
    globalThis.fetch = (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch
    const name = `@scope/fields-${Date.now()}`
    try {
      const { failures } = await resolveOnline([{ name, version: '1.0.0' }], online)
      assert.deepStrictEqual(
        failures.toSorted((a, b) => a.lookup.localeCompare(b.lookup)),
        [
          { lookup: 'installed', name, version: '1.0.0', reason: 'HTTP 404' },
          { lookup: 'latest', name, reason: 'HTTP 404' }
        ]
      )
    } finally {
      globalThis.fetch = original
    }
  })

  const reasons: [string, () => Promise<unknown>, string[]][] = [
    [
      'a network error',
      async () => {
        throw new Error('ECONNRESET')
      },
      ['1.0.0 (network error: ECONNRESET)', 'latest (network error: ECONNRESET)']
    ],
    [
      'a timeout',
      async () => {
        throw new DOMException('slow', 'TimeoutError')
      },
      ['1.0.0 (timeout)', 'latest (timeout)']
    ],
    [
      'a response that is not an object',
      async () => ({ ok: true, json: async () => [] }),
      ['1.0.0 (malformed response)', 'latest (malformed response)']
    ],
    [
      'a null response',
      async () => ({ ok: true, json: async () => null }),
      ['1.0.0 (malformed response)', 'latest (malformed response)']
    ],
    [
      'a numeric response',
      async () => ({ ok: true, json: async () => 1 }),
      ['1.0.0 (malformed response)', 'latest (malformed response)']
    ],
    [
      'a latest document with no version',
      async () => ({ ok: true, json: async () => ({}) }),
      ['latest (no version in response)']
    ],
    [
      'a latest document with an empty version',
      async () => ({ ok: true, json: async () => ({ version: '' }) }),
      ['latest (no version in response)']
    ]
  ]
  for (const [index, [label, fetchMock, expected]] of reasons.entries()) {
    it(`reports ${label} with its reason`, async () => {
      const { resolveOnline } = await import('../../src/registry/client.ts')
      const original = globalThis.fetch
      globalThis.fetch = fetchMock as unknown as typeof fetch
      // A successful lookup is cached, so each case needs a package of its own.
      const name = `reason-${index}`
      try {
        const { failures } = await resolveOnline([{ name, version: '1.0.0' }], online)
        assert.deepStrictEqual(
          labels(failures).toSorted(),
          expected.map(reason => `${name}@${reason}`)
        )
      } finally {
        globalThis.fetch = original
      }
    })
  }

  // Regression: both read "network error", so a user could not tell a proxy's
  // login page from a registry that is down.
  it('tells an HTML page from a refused connection', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const project = mkdtempSync(join(tmpdir(), 'semver-ranger-reasons-'))
    const portal = createServer((_request, response) => response.end('<html>Sign in</html>'))
    const down = createServer()
    portal.listen(0, '127.0.0.1')
    down.listen(0, '127.0.0.1')
    await Promise.all([once(portal, 'listening'), once(down, 'listening')])
    const portOf = (server: Server) => (server.address() as AddressInfo).port
    writeFileSync(
      join(project, '.npmrc'),
      `@portal:registry=http://127.0.0.1:${portOf(portal)}/\n` +
        `@down:registry=http://127.0.0.1:${portOf(down)}/\n`
    )
    down.close()
    await once(down, 'close')
    try {
      const { failures } = await resolveOnline(
        [
          { name: '@portal/a', version: '1.0.0' },
          { name: '@down/a', version: '1.0.0' }
        ],
        { projectDir: project }
      )
      assert.deepStrictEqual(labels(failures).toSorted(), [
        '@down/a@1.0.0 (network error: ECONNREFUSED)',
        '@down/a@latest (network error: ECONNREFUSED)',
        '@portal/a@1.0.0 (malformed response)',
        '@portal/a@latest (malformed response)'
      ])
    } finally {
      portal.close()
      rmSync(project, { recursive: true, force: true })
    }
  })
})
