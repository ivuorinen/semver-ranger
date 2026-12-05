import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import type { RequestListener } from 'node:http'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  CLI,
  found,
  GLOBALCONFIG_ENV,
  lockfile,
  ONE_PACKAGE,
  parseJson,
  preload,
  project,
  REGISTRY_ENV,
  run,
  runOnePackage,
  TERMINAL,
  USERCONFIG_ENV,
  withRegistry
} from './helpers.ts'

describe('registry selection', () => {
  it('sends a scoped package to the registry .npmrc names for its scope', async () => {
    const seen: string[] = []
    const answer: RequestListener = (req, res) => {
      seen.push(String(req.url))
      res.end('{"version":"1.0.0"}')
    }
    const failing: RequestListener = (_req, res) => {
      res.statusCode = 500
      res.end('{}')
    }
    await withRegistry(answer, async scoped => {
      await withRegistry(failing, async other => {
        const dir = project({
          'package-lock.json': lockfile({ 'node_modules/@acme/secret': { version: '1.0.0' } }),
          '.npmrc': `registry=${other}/\n@acme:registry=${scoped}/\n`
        })
        const result = await run(dir, ['--json'])
        assert.strictEqual(result.code, 0)
        assert.ok(!result.stderr.includes('failed'), result.stderr)
        assert.deepStrictEqual(seen.toSorted(), ['/@acme%2Fsecret/1.0.0', '/@acme%2Fsecret/latest'])
      })
    })
  })
})

describe('proxy configuration', () => {
  const WARNING = /a proxy is configured in the environment but Node is not using it/u
  const PROXY = 'http://127.0.0.1:9'

  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    it(`warns that Node is ignoring ${name}`, async () => {
      await withRegistry(found, async url => {
        const dir = project({ 'package-lock.json': ONE_PACKAGE })
        const result = await run(dir, ['--json'], { [name]: PROXY, [REGISTRY_ENV]: url })
        assert.strictEqual(result.code, 0)
        assert.match(result.stderr, WARNING)
        const advice =
          'Re-run with NODE_USE_ENV_PROXY=1 to route registry requests through it, ' +
          'or pass --offline.'
        assert.ok(result.stderr.includes(advice), result.stderr)
      })
    })
  }

  it('treats an empty proxy variable as unset', async () => {
    await withRegistry(found, async url => {
      const dir = project({ 'package-lock.json': ONE_PACKAGE })
      const result = await run(dir, ['--json'], { HTTPS_PROXY: '', [REGISTRY_ENV]: url })
      assert.doesNotMatch(result.stderr, WARNING)
    })
  })

  it('does not warn on an offline run, which uses no network', async () => {
    const dir = project({ 'package-lock.json': ONE_PACKAGE })
    const result = await run(dir, ['--offline', '--json'], { HTTPS_PROXY: PROXY })
    assert.doesNotMatch(result.stderr, WARNING)
  })

  // engines.node admits Node 24.0-24.4, which predate the --use-env-proxy flag and
  // exit on it before the CLI starts; the environment variable works on all of them.
  const honoured: [string, Record<string, string>, string[]][] = [
    ['NODE_USE_ENV_PROXY=1', { NODE_USE_ENV_PROXY: '1' }, []],
    ...(process.allowedNodeEnvironmentFlags.has('--use-env-proxy')
      ? ([
          ['--use-env-proxy', {}, ['--use-env-proxy']],
          ['--use-env-proxy in NODE_OPTIONS', { NODE_OPTIONS: '--use-env-proxy' }, []]
        ] as [string, Record<string, string>, string[]][])
      : [])
  ]
  for (const [label, env, nodeArgs] of honoured) {
    it(`does not warn when ${label} makes Node use the proxy`, async () => {
      await withRegistry(found, async url => {
        const dir = project({ 'package-lock.json': ONE_PACKAGE })
        const result = await run(
          dir,
          ['--json'],
          // NO_PROXY keeps the stand-in registry reachable without a real proxy.
          { HTTPS_PROXY: PROXY, NO_PROXY: '127.0.0.1', [REGISTRY_ENV]: url, ...env },
          nodeArgs
        )
        assert.strictEqual(result.code, 0, result.stderr)
        assert.doesNotMatch(result.stderr, WARNING)
      })
    })
  }
})

describe('registry stage', () => {
  it('counts lookups on a terminal and notes the cached ones on a later run', async () => {
    await withRegistry(found, async url => {
      const dir = project({ 'package-lock.json': ONE_PACKAGE })
      const env = { [REGISTRY_ENV]: url }
      const first = await run(dir, ['--json'], env, [TERMINAL])
      // ⠋ is each spinner's opening frame; ✔ is the line it leaves behind.
      for (const line of [
        /⠋\S* Parsing package-lock\.json\r/u,
        /✔\S* Parsed package-lock\.json \(1 packages\)\n/u,
        /⠋\S* Reading local packages\r/u,
        /✔\S* Reading local packages\n/u,
        /⠋\S* Fetching registry data\.\.\. 0\/1\r/u
      ]) {
        assert.match(first.stderr, line)
      }
      assert.match(first.stderr, /Fetching registry data\.\.\. 1\/1\n/u)
      assert.ok(!first.stderr.includes('cached'), first.stderr)

      const second = await run(dir, ['--json'], env, [TERMINAL])
      assert.match(second.stderr, /Fetching registry data\.\.\. 1\/1 \(1 cached\)\n/u)
    })
  })

  it('shows the running count while a slow lookup is still in flight', async () => {
    // p4 answers last, so the count stands at four while it is in flight.
    const slowLast: RequestListener = (req, res) => {
      const respond = (): void => {
        res.end('{"version":"1.0.0"}')
      }
      // Literal delays: a timer argument derived from the request reads as code injection.
      if (String(req.url).includes('/p4')) setTimeout(respond, 250)
      else setTimeout(respond, 0)
    }
    await withRegistry(slowLast, async url => {
      const packages = Object.fromEntries(
        [0, 1, 2, 3, 4].map(i => [`node_modules/p${i}`, { version: '1.0.0' }])
      )
      const dir = project({ 'package-lock.json': lockfile(packages) })
      const result = await run(dir, ['--json'], { [REGISTRY_ENV]: url }, [TERMINAL])
      assert.strictEqual(result.code, 0, result.stderr)
      assert.match(result.stderr, /Fetching registry data\.\.\. 4\/5\r/u)
    })
  })

  it('still finishes the progress line when there is nothing to fetch', async () => {
    const dir = project({ 'package-lock.json': lockfile({}) })
    const result = await run(dir, ['--json'], {}, [TERMINAL])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.match(result.stderr, /Fetching registry data\.\.\. 0\/0\n/u)
  })

  // A lookup that throws is a bug the parsers now rule out: a lockfile name that is
  // not a string is refused before the registry pass, and requests.test.ts covers
  // the workers' handling with one injected directly.
  it('closes the progress line when the registry pass throws', async () => {
    const dir = project({ 'package-lock.json': ONE_PACKAGE })
    // An unreadable .npmrc stops the run rather than send scoped names to the
    // default registry.
    mkdirSync(join(dir, '.npmrc'))
    const result = await run(dir, [], {}, [TERMINAL])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /✖\S* Fetching registry data\n/u)
    assert.match(result.stderr, /Error: cannot read \S*\.npmrc/u)
  })

  it('keeps fetched data when the run fails after the registry pass', async () => {
    await withRegistry(found, async url => {
      // Yarn classic filters dev packages after the lookups, and a workspaces
      // field that is not a list of patterns fails that filter.
      const dir = project({
        'yarn.lock': 'a@^1:\n  version "1.0.0"\n',
        'package.json': JSON.stringify({ dependencies: { a: '^1' }, workspaces: 'packages/*' })
      })
      const result = await run(dir, ['--no-dev'], { [REGISTRY_ENV]: url })
      assert.strictEqual(result.code, 1)
      assert.match(result.stderr, /Error: --no-dev cannot read the workspaces field/u)
      const saved = readFileSync(join(dir, '.cache/semver-ranger/versions-2.json'), 'utf8')
      assert.ok(`${url}|a@1.0.0` in (JSON.parse(saved) as object), saved)
    })
  })

  // Regression: one non-string engines value made the cache drop the whole object,
  // so the run after the one that fetched it reported a wider safe range.
  it('reports the same range from a warm cache as from a cold one', async () => {
    const docs: Record<string, object> = {
      '/a/1.0.0': { version: '1.0.0', engines: { node: '>=14', npm: 7 } },
      '/b/1.0.0': { version: '1.0.0', engines: { node: '>=12' } }
    }
    const answer: RequestListener = (req, res) => {
      res.end(JSON.stringify(docs[String(req.url)] ?? { version: '1.0.0' }))
    }
    await withRegistry(answer, async url => {
      const dir = project({
        'package-lock.json': JSON.stringify({
          lockfileVersion: 1,
          dependencies: { a: { version: '1.0.0' }, b: { version: '1.0.0' } }
        })
      })
      const node = async () => {
        const result = await run(dir, ['--json'], { [REGISTRY_ENV]: url })
        assert.strictEqual(result.code, 0, result.stderr)
        return parseJson(result.stdout).targets.find(target => target.name === 'node')
      }
      const cold = await node()
      assert.deepStrictEqual(cold?.installed.verdict, { kind: 'range', range: '>=14.0.0' })
      assert.deepStrictEqual(await node(), cold)
    })
  })

  // Regression: the cache was written only when a run ended, so Ctrl-C threw away
  // every response fetched so far.
  it('saves the fetched data and exits 130 when interrupted', { timeout: 15_000 }, async () => {
    // p0's two lookups are answered; every later request hangs.
    const answerFirst: RequestListener = (req, res) => {
      if (String(req.url).startsWith('/p0/')) res.end('{"version":"1.0.0"}')
    }
    await withRegistry(answerFirst, async url => {
      const packages = Object.fromEntries(
        [0, 1].map(i => [`node_modules/p${i}`, { version: '1.0.0' }])
      )
      const dir = project({ 'package-lock.json': lockfile(packages) })
      const child = execFile(process.execPath, ['--no-warnings', TERMINAL, CLI, '--json'], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          XDG_CACHE_HOME: join(dir, '.cache'),
          [USERCONFIG_ENV]: join(dir, 'no-such-npmrc'),
          [GLOBALCONFIG_ENV]: join(dir, 'no-such-global-npmrc'),
          [REGISTRY_ENV]: url
        }
      })
      const exited = new Promise<number | null>(resolve => child.on('exit', resolve))
      try {
        // The count reaches 1 only once p0's answer is in the child's cache. Two
        // answers sent by the server said nothing about the child having read them.
        await new Promise<void>((resolve, reject) => {
          let stderr = ''
          child.stderr?.on('data', (chunk: string) => {
            stderr += chunk
            if (stderr.includes('Fetching registry data... 1/2')) resolve()
          })
          child.on('exit', () => reject(new Error(`exited before recording p0:\n${stderr}`)))
        })
        child.kill('SIGINT')
        assert.strictEqual(await exited, 130)
      } finally {
        child.kill()
      }
      const saved = readFileSync(join(dir, '.cache/semver-ranger/versions-2.json'), 'utf8')
      assert.ok(`${url}|p0@1.0.0` in (JSON.parse(saved) as object), saved)
    })
  })

  it('warns, without failing, when the cache cannot be saved', async () => {
    await withRegistry(found, async url => {
      const dir = project({ 'package-lock.json': ONE_PACKAGE, 'a-file': '' })
      const result = await run(dir, ['--json'], {
        [REGISTRY_ENV]: url,
        XDG_CACHE_HOME: join(dir, 'a-file')
      })
      assert.strictEqual(result.code, 0)
      assert.match(result.stderr, /Warning: could not persist the registry cache: .*ENOTDIR/u)
    })
  })

  // The breaker trips on the eighth stalled package; the three started beside it
  // still run, so 11 of 12 are looked up.
  it('stops at a stalled registry and says how much it skipped', async () => {
    const packages = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`node_modules/p${i}`, { version: '1.0.0' }])
    )
    const stalled = preload(
      "globalThis.fetch = () => Promise.reject(new DOMException('slow', 'TimeoutError'))"
    )
    const dir = project({ 'package-lock.json': lockfile(packages) })
    const result = await run(dir, ['--json'], {}, [stalled])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.match(
      result.stderr,
      /so 1 package\(s\) were not looked up\. Re-run when it is reachable, or pass --offline\./u
    )
    assert.match(result.stderr, /22 registry lookup\(s\) failed/u)
    const { unresolved, registry } = parseJson(result.stdout)
    assert.deepStrictEqual([unresolved.length, registry], [22, { mode: 'online', skipped: 1 }])
  })

  it('does not mention skipped packages when the registry answered', async () => {
    const result = await runOnePackage(found)
    assert.ok(!result.stderr.includes('not looked up'), result.stderr)
  })
})
