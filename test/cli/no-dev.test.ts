import assert from 'node:assert/strict'
import type { RequestListener } from 'node:http'
import { describe, it } from 'node:test'

import {
  cachedLatest,
  found,
  lockfile,
  notFound,
  ONE_PACKAGE,
  parseJson,
  preload,
  project,
  REGISTRY_ENV,
  run,
  runOnePackage,
  serve,
  withRegistry
} from './helpers.ts'
import type { Run } from './helpers.ts'

/**
 * Runs `--no-dev --json` on a Yarn Classic project against a registry that answers 404.
 * @param {string} lock The yarn.lock text.
 * @param {Record<string, unknown>} manifest The package.json contents.
 * @returns {Promise<Run>} The exit code and both output streams.
 */
async function runYarnNoDevAt404(lock: string, manifest: Record<string, unknown>): Promise<Run> {
  const { server, url } = await serve(notFound)
  try {
    const dir = project({ 'yarn.lock': lock, 'package.json': JSON.stringify(manifest) })
    return await run(dir, ['--no-dev', '--json'], { [REGISTRY_ENV]: url })
  } finally {
    server.close()
  }
}

/**
 * Runs the CLI, requires exit code 0, and returns the first target's installed
 * verdict. The tests that only check that verdict each spelled these lines
 * out, and MegaLinter's jscpd failed the PR on the copies.
 * @param {string} dir The project directory.
 * @param {string[]} args The command-line arguments.
 * @returns {Promise<unknown>} The verdict, or undefined when there is no target.
 */
async function firstVerdict(dir: string, args: string[]): Promise<unknown> {
  const result = await run(dir, args)
  assert.strictEqual(result.code, 0, result.stderr)
  return parseJson(result.stdout).targets[0]?.installed.verdict
}

describe('--no-dev', () => {
  const packages = lockfile({
    'node_modules/prod': { version: '1.0.0', engines: { node: '>=10' } },
    'node_modules/tool': { version: '1.0.0', dev: true, engines: { node: '>=99' } }
  })

  it('reads package.json next to the lockfile, not in the working directory', async () => {
    const engines = (node: string): string =>
      JSON.stringify({ version: '1.0.0', engines: { node } })
    const dir = project({
      'sub/yarn.lock': 'prod@^1:\n  version "1.0.0"\n\ntool@^1:\n  version "1.0.0"\n',
      'sub/package.json': '{"dependencies":{"prod":"^1"},"devDependencies":{"tool":"^1"}}',
      'sub/node_modules/prod/package.json': engines('>=10'),
      'sub/node_modules/tool/package.json': engines('>=99')
    })
    const verdict = await firstVerdict(dir, ['sub/yarn.lock', '--offline', '--no-dev', '--json'])
    assert.deepStrictEqual(verdict, { kind: 'range', range: '>=10.0.0' })
  })

  it('removes dev-only packages from the result', async () => {
    const dir = project({
      'package-lock.json': packages,
      'package.json': JSON.stringify({
        dependencies: { prod: '^1' },
        devDependencies: { tool: '^1' }
      })
    })
    const verdict = await firstVerdict(dir, ['--offline', '--no-dev', '--json'])
    assert.deepStrictEqual(verdict, { kind: 'range', range: '>=10.0.0' })
  })

  // Regression: yarn.lock records no peers, so without node_modules the filter ran
  // before the registry supplied react-dom's and dropped react.
  it('keeps a dev dependency that a Yarn Classic production package names as a peer', async () => {
    const manifests: Record<string, object> = {
      'react-dom': { version: '18.2.0', peerDependencies: { react: '^18.2.0' } },
      react: { version: '18.2.0', engines: { node: '>=0.10.0' } }
    }
    const answer: RequestListener = (req, res) => {
      res.end(JSON.stringify(manifests[String(req.url).split('/')[1] ?? '']))
    }
    await withRegistry(answer, async url => {
      const dir = project({
        'yarn.lock':
          'react-dom@^18.2.0:\n  version "18.2.0"\n\nreact@^18.2.0:\n  version "18.2.0"\n',
        'package.json': JSON.stringify({
          dependencies: { 'react-dom': '^18.2.0' },
          devDependencies: { react: '^18.2.0' }
        })
      })
      const result = await run(dir, ['--no-dev', '--json'], { [REGISTRY_ENV]: url })
      assert.strictEqual(result.code, 0, result.stderr)
      const node = parseJson(result.stdout).targets.find(target => target.name === 'node')
      assert.deepStrictEqual(node?.installed.verdict, { kind: 'range', range: '>=0.10.0' })
    })
  })

  const yarnLocks: [string, string][] = [
    ['Yarn Classic', 'prod@^1:\n  version "1.0.0"\n'],
    [
      'Yarn Berry',
      '__metadata:\n  version: 8\n\n' +
        '"prod@npm:^1":\n  version: 1.0.0\n  resolution: "prod@npm:1.0.0"\n'
    ]
  ]
  for (const [format, lock] of yarnLocks) {
    it(`fails for ${format} without package.json rather than leave dev packages in`, async () => {
      const result = await run(project({ 'yarn.lock': lock }), ['--offline', '--no-dev', '--json'])
      assert.strictEqual(result.code, 1)
      assert.match(result.stderr, /--no-dev needs a readable package\.json in \S+\n/u)
    })

    it(`fails for ${format} on an unparseable package.json`, async () => {
      const dir = project({ 'yarn.lock': lock, 'package.json': '{ not json' })
      const result = await run(dir, ['--offline', '--no-dev', '--json'])
      assert.strictEqual(result.code, 1)
      assert.match(result.stderr, /--no-dev needs a readable package\.json in .*: .*JSON/u)
    })

    // Regression: package.json was cast unchecked, so `[]` read as a manifest with
    // no dependencies and every package stayed in as production, exit 0; and a
    // string devDependencies named no dev package, so dev-only ones stayed in.
    for (const [content, reason] of [
      ['[]', 'not a JSON object'],
      ['{"devDependencies":"b"}', '"devDependencies" is not an object']
    ]) {
      it(`fails for ${format} on a package.json holding ${content}`, async () => {
        const dir = project({ 'yarn.lock': lock, 'package.json': content })
        const result = await run(dir, ['--offline', '--no-dev', '--json'])
        assert.strictEqual(result.code, 1)
        assert.ok(
          result.stderr.includes(`--no-dev needs a readable package.json in ${dir}: ${reason}\n`),
          result.stderr
        )
      })
    }
  }

  // Regression: --no-dev demanded package.json for every format, although npm's
  // filter reads the lockfile's dev flags and pnpm's reads its importers.
  const PNPM_LOCK = [
    "lockfileVersion: '9.0'",
    'importers:',
    '  .:',
    '    dependencies:',
    '      prod: {specifier: ^1, version: 1.0.0}',
    '    devDependencies:',
    '      tool: {specifier: ^1, version: 1.0.0}',
    'packages:',
    "  prod@1.0.0: {engines: {node: '>=10'}}",
    "  tool@1.0.0: {engines: {node: '>=99'}}",
    'snapshots:',
    '  prod@1.0.0: {}',
    '  tool@1.0.0: {}',
    ''
  ].join('\n')
  const lockfileOnly: [string, Record<string, string>][] = [
    ['npm', { 'package-lock.json': packages }],
    ['pnpm', { 'pnpm-lock.yaml': PNPM_LOCK }]
  ]
  for (const [format, files] of lockfileOnly) {
    it(`filters a ${format} lockfile with no package.json beside it`, async () => {
      const verdict = await firstVerdict(project(files), ['--offline', '--no-dev', '--json'])
      assert.deepStrictEqual(verdict, { kind: 'range', range: '>=10.0.0' })
    })
  }

  it('filters an npm lockfile and warns when package.json is unparseable', async () => {
    const dir = project({ 'package-lock.json': packages, 'package.json': '{ not json' })
    const result = await run(dir, ['--offline', '--no-dev', '--json'])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.match(result.stderr, /skipping peer detection, package\.json is unusable/u)
    assert.deepStrictEqual(parseJson(result.stdout).targets[0]?.installed.verdict, {
      kind: 'range',
      range: '>=10.0.0'
    })
  })

  // Regression: Yarn Classic filters after the registry pass, and the lookups of
  // the dev packages it then removed were still reported as unresolved.
  it('reports only the lookups of packages the Yarn Classic filter keeps', async () => {
    const dir = project({
      'yarn.lock': 'a@^1.0.0:\n  version "1.0.0"\n\nb@^1.0.0:\n  version "1.0.0"\n',
      'package.json': JSON.stringify({
        dependencies: { a: '^1.0.0' },
        devDependencies: { b: '^1.0.0' }
      })
    })
    const result = await run(dir, ['--offline', '--no-dev', '--json'])
    assert.strictEqual(result.code, 0, result.stderr)
    const { unresolved, registry } = parseJson(result.stdout)
    assert.deepStrictEqual(unresolved, [
      { lookup: 'installed', name: 'a', version: '1.0.0', reason: 'no metadata' }
    ])
    assert.deepStrictEqual(registry, { mode: 'offline', latestUncached: 1 })
    assert.match(result.stderr, /1 package\(s\) have no metadata offline/u)
    assert.match(result.stderr, /latest data is not cached for 1 package\(s\)/u)
  })

  it('keeps a failed latest lookup of a package the Yarn Classic filter keeps', async () => {
    const result = await runYarnNoDevAt404(
      'a@^1.0.0:\n  version "1.0.0"\n\nb@^1.0.0:\n  version "1.0.0"\n',
      { dependencies: { a: '^1.0.0' }, devDependencies: { b: '^1.0.0' } }
    )
    assert.strictEqual(result.code, 0, result.stderr)
    assert.deepStrictEqual(parseJson(result.stdout).unresolved, [
      { lookup: 'installed', name: 'a', version: '1.0.0', reason: 'HTTP 404' },
      { lookup: 'latest', name: 'a', reason: 'HTTP 404' }
    ])
    // A latest lookup has no version, and the warning still names it `a@latest`.
    assert.match(result.stderr, /a@1\.0\.0 \(HTTP 404\), a@latest \(HTTP 404\)\n/u)
  })

  // Regression: latest failures were kept by name, so a kept file copy of `a`
  // carried the failed latest lookup of the registry copy only a dev tool needs.
  it('drops a failed latest lookup that only a removed registry copy made', async () => {
    const result = await runYarnNoDevAt404(
      [
        '"a@file:./a":\n  version "1.0.0"\n',
        'a@^2:\n  version "2.0.0"\n',
        'tool@^1:\n  version "1.0.0"\n  dependencies:\n    a "^2"\n'
      ].join('\n'),
      { dependencies: { a: 'file:./a' }, devDependencies: { tool: '^1' } }
    )
    assert.strictEqual(result.code, 0, result.stderr)
    assert.deepStrictEqual(parseJson(result.stdout).unresolved, [
      { lookup: 'installed', name: 'a', version: '1.0.0', reason: 'not from a registry' }
    ])
  })

  // Regression: a latest lookup was a failure whose version read `latest`, and a
  // file package whose lockfile version is `latest` matched it. The filter took
  // its failure for a latest lookup of a name no registry copy keeps, and
  // dropped it, so its unknown constraints went unreported.
  it('keeps the failure of a kept file package whose version reads latest', async () => {
    const dir = project({
      'yarn.lock': '"local@file:./local":\n  version "latest"\n',
      'package.json': JSON.stringify({ dependencies: { local: 'file:./local' } })
    })
    const result = await run(dir, ['--offline', '--no-dev', '--json'])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.deepStrictEqual(parseJson(result.stdout).unresolved, [
      { lookup: 'installed', name: 'local', version: 'latest', reason: 'not from a registry' }
    ])
  })

  // At a stalled registry the breaker leaves the twelfth package unlooked-up; it is
  // the dev one, so after the Yarn Classic filter nothing analysed was skipped.
  it('does not count a dev package the Yarn Classic filter removes as skipped', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, '0')}`)
    const stalled = preload(
      "globalThis.fetch = () => Promise.reject(new DOMException('slow', 'TimeoutError'))"
    )
    const dir = project({
      'yarn.lock': names.map(name => `${name}@^1:\n  version "1.0.0"\n`).join('\n'),
      'package.json': JSON.stringify({
        dependencies: Object.fromEntries(names.slice(0, 11).map(name => [name, '^1'])),
        devDependencies: { p11: '^1' }
      })
    })
    const result = await run(dir, ['--no-dev', '--json'], {}, [stalled])
    assert.strictEqual(result.code, 0, result.stderr)
    const { unresolved, registry } = parseJson(result.stdout)
    assert.deepStrictEqual([unresolved.length, registry], [22, { mode: 'online', skipped: 0 }])
    assert.ok(!result.stderr.includes('not looked up'), result.stderr)
  })
})

describe('warnings about missing constraints', () => {
  const classic = (count: number): string =>
    Array.from({ length: count }, (_, i) => `p${i}@^1:\n  version "1.0.0"\n`).join('\n')

  it('still runs, and warns, when package.json is unparseable', async () => {
    const dir = project({
      'package-lock.json': ONE_PACKAGE,
      'package.json': '{ not json'
    })
    const result = await run(dir, ['--offline', '--json'])
    assert.strictEqual(result.code, 0)
    assert.match(result.stderr, /skipping peer detection/u)
  })

  // Regression: a package.json holding null was taken for a missing one, so peer
  // detection was skipped without a word.
  it('warns when package.json holds null', async () => {
    const dir = project({ 'package-lock.json': ONE_PACKAGE, 'package.json': 'null' })
    const result = await run(dir, ['--offline', '--json'])
    assert.strictEqual(result.code, 0)
    assert.match(
      result.stderr,
      /skipping peer detection, package\.json is unusable: not a JSON object\n/u
    )
  })

  it('warns offline about a package nothing can vouch for', async () => {
    const dir = project({
      'yarn.lock': 'a@^1:\n  version "1.0.0"\n\nb@^1:\n  version "1.0.0"\n',
      'node_modules/a/package.json': '{"version":"1.0.0","engines":{"node":">=10"}}'
    })
    const result = await run(dir, ['--offline', '--json'])
    assert.strictEqual(result.code, 0)
    assert.match(result.stderr, /1 package\(s\) have no metadata offline/u)
    assert.match(result.stderr, /b@1\.0\.0 \(no metadata\)/u)
  })

  it('names all five when exactly five are unresolved', async () => {
    const result = await run(project({ 'yarn.lock': classic(5) }), ['--offline', '--json'])
    assert.match(result.stderr, /5 package\(s\) have no metadata offline/u)
    const named = [0, 1, 2, 3, 4].map(i => `p${i}@1.0.0 (no metadata)`).join(', ')
    assert.ok(result.stderr.includes(`  ${named}\n`), result.stderr)
    assert.ok(!result.stderr.includes('more'), result.stderr)
  })

  it('names five and counts the rest', async () => {
    const result = await run(project({ 'yarn.lock': classic(7) }), ['--offline', '--json'])
    assert.match(result.stderr, /7 package\(s\) have no metadata offline/u)
    assert.match(result.stderr, /p4@1\.0\.0 \(no metadata\), and 2 more\n/u)
    assert.ok(!result.stderr.includes('p5@'), result.stderr)
  })

  // Regression: offline, the latest range was built from whichever packages had a
  // cached latest entry, and nothing said the others were missing.
  it('warns offline when latest data is not cached for every package', async () => {
    const dir = project({
      'package-lock.json': lockfile({
        'node_modules/a': { version: '1.0.0' },
        'node_modules/b': { version: '1.0.0' }
      }),
      '.cache/semver-ranger/versions-2.json': JSON.stringify({
        'a@1.0.0': { engines: { node: '>=14' } },
        'b@1.0.0': { engines: { node: '>=16' } }
      }),
      '.cache/semver-ranger/latest-2.json': cachedLatest({
        a: { version: '2.0.0', engines: { node: '>=18' } }
      })
    })
    const result = await run(dir, ['--offline', '--json'])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.strictEqual(
      result.stderr,
      'Warning: latest data is not cached for 1 package(s); the latest ranges are partial.\n'
    )
  })

  it('names the lookups that failed', async () => {
    const result = await runOnePackage(notFound)
    assert.strictEqual(result.code, 0)
    assert.match(result.stderr, /2 registry lookup\(s\) failed/u)
    assert.match(result.stderr, /a@1\.0\.0 \(HTTP 404\)/u)
  })

  // Regression: --json carried no sign of failed lookups, so a script read an
  // analysis whose every lookup failed as a clean, unconstrained one.
  it('lists the failed lookups in the JSON output', async () => {
    const result = await runOnePackage(notFound)
    assert.strictEqual(result.code, 0)
    const { unresolved, registry } = parseJson(result.stdout)
    assert.deepStrictEqual(unresolved, [
      { lookup: 'installed', name: 'a', version: '1.0.0', reason: 'HTTP 404' },
      { lookup: 'latest', name: 'a', reason: 'HTTP 404' }
    ])
    assert.deepStrictEqual(registry, { mode: 'online', skipped: 0 })
  })

  it('does not blame npm v1 for an empty analysis of another lockfile', async () => {
    const dir = project({ 'yarn.lock': 'a@^1:\n  version "1.0.0"\n' })
    const result = await run(dir, ['--offline', '--json'])
    assert.match(result.stderr, /no engine or peer constraints were resolved\./u)
    assert.match(result.stderr, /Run without --offline, or install node_modules\./u)
    assert.ok(!result.stderr.includes('lockfileVersion'), result.stderr)
  })

  it('does not suggest dropping --offline to a run that was online', async () => {
    const result = await runOnePackage(found)
    assert.match(result.stderr, /no engine or peer constraints were resolved\.\n/u)
    assert.ok(!result.stderr.includes('--offline'), result.stderr)
  })

  it('says nothing about constraints when there are no packages', async () => {
    const result = await run(project({ 'package-lock.json': lockfile({}) }), ['--offline'])
    assert.strictEqual(result.stderr, '')
  })
})
