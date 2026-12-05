import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, mock } from 'node:test'
import type { Package } from '../../src/types.ts'
import { labels, makeDualFetch, makeFailFetch, online } from './helpers.ts'

describe('registry requests', () => {
  /**
   * Replaces fetch for one call, restoring it afterwards.
   * @param {typeof fetch} replacement The mock to install.
   * @param {Function} body The work to do while it is installed.
   * @returns {Promise<void>} Resolves when the body has finished.
   */
  async function withFetch(replacement: unknown, body: () => Promise<void>): Promise<void> {
    const original = globalThis.fetch
    globalThis.fetch = replacement as typeof fetch
    try {
      await body()
    } finally {
      globalThis.fetch = original
    }
  }

  const stamp = Date.now()
  const pkgs = (label: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({ name: `${label}-${stamp}-${i}`, version: '1.0.0' }))
  const timeout = async () => {
    throw new DOMException('timed out', 'TimeoutError')
  }

  // Regression: nothing stopped at a stalled registry, at 10 s per round.
  // The breaker trips on the eighth stalled package in a row; the three packages
  // other workers had started by then still run, so 11 of 40 are looked up.
  it('stops after consecutive packages whose every request timed out', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    let calls = 0
    const stall = pkgs('stall', 40)
    await withFetch(
      async () => {
        calls += 1
        return await timeout()
      },
      async () => {
        const result = await resolveOnline(stall, online)
        assert.strictEqual(calls, 22)
        assert.strictEqual(result.packages.length, 40)
        assert.deepStrictEqual(result.skipped, stall.slice(11))
      }
    )
  })

  // Regression: the breaker expected two requests per package, so once the version
  // lookups were cached only /latest went out and no batch ever counted as stalled.
  it('stops at a stalled registry when the version lookups are cached', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const { setVersionData } = await import('../../src/cache/index.ts')
    const warm = pkgs('warm-stall', 40)
    for (const { name } of warm) setVersionData(`${name}@1.0.0`, {})
    let calls = 0
    await withFetch(
      async () => {
        calls += 1
        return await timeout()
      },
      async () => {
        const result = await resolveOnline(warm, online)
        assert.strictEqual(calls, 11)
        assert.deepStrictEqual(result.skipped, warm.slice(11))
      }
    )
  })

  // Regression: one stall count for the run let a dead scoped registry stop the
  // lookups of packages that a responsive registry would have answered for.
  it('stops only the registry that stalled', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const project = mkdtempSync(join(tmpdir(), 'semver-ranger-stall-scope-'))
    writeFileSync(join(project, '.npmrc'), '@dead:registry=https://dead.example/\n')
    const dead = pkgs('@dead/x', 12)
    const live = pkgs('live', 4)
    const answering = async (input: unknown) =>
      String(input).startsWith('https://dead.example/')
        ? await timeout()
        : { ok: false, status: 404 }
    try {
      await withFetch(answering, async () => {
        const result = await resolveOnline([...dead, ...live], {
          projectDir: project
        })
        assert.deepStrictEqual(result.skipped, dead.slice(11))
      })
    } finally {
      rmSync(project, { recursive: true, force: true })
    }
  })

  it('counts only consecutive stalled packages', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    // Seven packages time out, one answers, seven more time out: fourteen stalled,
    // never eight in a row.
    const interrupted = async (input: unknown) => {
      const index = Number(/-(\d+)\//u.exec(String(input))?.[1])
      return index % 8 === 7 ? { ok: false, status: 404 } : await timeout()
    }
    await withFetch(interrupted, async () => {
      const result = await resolveOnline(pkgs('interrupted', 16), online)
      assert.strictEqual(result.failures.length, 32)
      assert.deepStrictEqual(result.skipped, [])
    })
  })

  it('does not count a package whose requests only partly time out', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    // Every /latest times out, every version lookup answers.
    const partial = async (input: unknown) =>
      String(input).endsWith('/latest') ? await timeout() : { ok: false, status: 404 }
    await withFetch(partial, async () => {
      const result = await resolveOnline(pkgs('partial', 12), online)
      assert.strictEqual(result.failures.length, 24)
      assert.deepStrictEqual(result.skipped, [])
    })
  })

  it('keeps going when requests fail for a reason other than a timeout', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    await withFetch(makeFailFetch(), async () => {
      const result = await resolveOnline(pkgs('fail', 20), online)
      assert.deepStrictEqual(result.skipped, [])
      assert.strictEqual(result.failures.length, 40)
    })
  })

  it('does not treat a network error as a stalled registry', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const reset = async () => {
      throw new Error('ECONNRESET')
    }
    await withFetch(reset, async () => {
      const result = await resolveOnline(pkgs('reset', 20), online)
      assert.deepStrictEqual(result.skipped, [])
      assert.strictEqual(result.failures.length, 40)
    })
  })

  it('reports progress once per package', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const calls: number[][] = []
    await withFetch(makeFailFetch(), async () => {
      await resolveOnline(pkgs('progress', 8), {
        ...online,
        onProgress: (...args) => calls.push(args)
      })
    })
    assert.deepStrictEqual(
      calls,
      [1, 2, 3, 4, 5, 6, 7, 8].map(completed => [completed, 8, 0])
    )
  })

  // Regression: lookups ran in lockstep batches of four, so one slow response held
  // back the next package until the whole batch finished.
  it('starts the next package while a slow one is still in flight', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const events: string[] = []
    const slowFirst = async (input: unknown) => {
      const url = String(input)
      const index = Number(/-(\d+)\//u.exec(url)?.[1])
      if (!url.endsWith('/latest')) events.push(`start ${index}`)
      if (index === 0) {
        await new Promise(resolve => setTimeout(resolve, 50))
        events.push('slow done')
      }
      return { ok: false, status: 404 }
    }
    await withFetch(slowFirst, async () => {
      await resolveOnline(pkgs('pool', 5), online)
    })
    assert.ok(events.indexOf('start 4') < events.indexOf('slow done'), events.join(', '))
  })

  // A thrown lookup is a bug, not a failed request: it ends the run, and the other
  // workers stop taking packages instead of fetching on in the background.
  it('stops handing out packages when a lookup throws', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const fetched: string[] = []
    const record = async (input: unknown) => {
      fetched.push(String(input))
      return { ok: false, status: 404 }
    }
    const packages = pkgs('throws', 6).map((pkg, index) =>
      index === 4 ? { ...pkg, name: 123 as never } : pkg
    )
    await withFetch(record, async () => {
      await assert.rejects(resolveOnline(packages, online), TypeError)
    })
    // The fifth package goes to the first worker to free up, while three others are
    // still fetching. Those finish; the sixth never starts.
    assert.deepStrictEqual(
      [...new Set(fetched.map(url => /throws-\d+-(\d+)/u.exec(url)?.[1]))].toSorted(),
      ['0', '1', '2', '3']
    )
  })

  // Regression: every cache hit counted, beside a package count, so a warm run
  // showed `5/5 (10 cached)`.
  it('counts a package as cached only when neither lookup needs a request', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const { setVersionData, setLatestData } = await import('../../src/cache/index.ts')
    const [warm, half] = pkgs('cached-count', 2)
    setVersionData(`${warm.name}@1.0.0`, {})
    setVersionData(`${half.name}@1.0.0`, {})
    setLatestData(warm.name, { version: '1.0.0' })
    const calls: number[][] = []
    await withFetch(makeFailFetch(), async () => {
      await resolveOnline([warm, half], {
        ...online,
        onProgress: (...args) => calls.push(args)
      })
    })
    // The warm package finishes first and is the only one counted as cached.
    assert.deepStrictEqual(calls, [
      [1, 2, 1],
      [2, 2, 1]
    ])
  })

  // Regression: versions of one package, adjacent in yarn and pnpm lockfiles, each
  // requested /latest and each reported the same failure.
  it('requests /latest once for several versions of one package', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const [{ name }] = pkgs('versions', 1)
    // Five is more than the workers, so a version started later must not ask again either.
    const versions = ['1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0']
    const urls: string[] = []
    await withFetch(
      async (input: unknown) => {
        urls.push(String(input))
        return { ok: false, status: 404 }
      },
      async () => {
        const { failures } = await resolveOnline(
          versions.map(version => ({ name, version })),
          online
        )
        assert.deepStrictEqual(labels(failures).toSorted(), [
          ...versions.map(version => `${name}@${version} (HTTP 404)`),
          `${name}@latest (HTTP 404)`
        ])
      }
    )
    assert.strictEqual(urls.filter(url => url.endsWith('/latest')).length, 1)
  })

  it('sets a ten-second timeout on every request', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const signals: unknown[] = []
    const spy = mock.method(AbortSignal, 'timeout')
    try {
      await withFetch(
        async (_input: unknown, init?: RequestInit) => {
          signals.push(init?.signal)
          return { ok: false, status: 404 }
        },
        async () => {
          await resolveOnline(pkgs('signal', 1), online)
        }
      )
      assert.deepStrictEqual(
        spy.mock.calls.map(call => call.arguments),
        [[10_000], [10_000]]
      )
      const created = new Set<unknown>(spy.mock.calls.map(call => call.result))
      assert.strictEqual(signals.length, 2)
      assert.ok(signals.every(signal => created.has(signal)))
    } finally {
      spy.mock.restore()
    }
  })

  it('does not look up a workspace member', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    let calls = 0
    await withFetch(
      async () => {
        calls += 1
        return { ok: false, status: 404 }
      },
      async () => {
        const member: Package = {
          name: '@me/a',
          version: '1.0.0',
          unpublished: true,
          hasMetadata: true
        }
        const { failures, packages } = await resolveOnline([member], online)
        assert.strictEqual(calls, 0)
        assert.deepStrictEqual(failures, [])
        assert.deepStrictEqual(packages, [member])
      }
    )
  })

  // Regression: a git package's name was sent to the public registry, which could
  // also answer with an unrelated package of the same name.
  it('reports an unpublished package with no metadata without looking it up', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    let calls = 0
    await withFetch(
      async () => {
        calls += 1
        return { ok: false, status: 404 }
      },
      async () => {
        const fromGit: Package = { name: 'private-thing', version: '1.0.0', unpublished: true }
        const { failures, packages } = await resolveOnline([fromGit], online)
        assert.strictEqual(calls, 0)
        assert.deepStrictEqual(labels(failures), ['private-thing@1.0.0 (not from a registry)'])
        assert.deepStrictEqual(packages, [fromGit])
      }
    )
  })

  it('prefers registry data over lockfile data', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    await withFetch(
      makeDualFetch(
        { engines: { node: '>=20' }, peerDependencies: { a: '^2' } },
        { version: '1.0.0' }
      ),
      async () => {
        const [pkg] = pkgs('precedence', 1)
        const { packages } = await resolveOnline(
          [{ ...pkg, engines: { node: '>=10' }, peerDependencies: { a: '^1' } }],
          online
        )
        assert.strictEqual(packages[0].engines?.node, '>=20')
        assert.deepStrictEqual(packages[0].peerDependencies, { a: '^2' })
      }
    )
  })

  it('encodes lockfile values placed in the URL', async () => {
    const { resolveOnline } = await import('../../src/registry/client.ts')
    const urls: string[] = []
    await withFetch(
      async (input: unknown) => {
        urls.push(String(input))
        return { ok: false, status: 404 }
      },
      async () => {
        await resolveOnline([{ name: '@a/b/../c', version: '../../x?y=1' }], online)
      }
    )
    assert.ok(
      urls.some(url => url.endsWith('/@a%2Fb%2F..%2Fc/..%2F..%2Fx%3Fy%3D1')),
      urls.join()
    )
  })
})
