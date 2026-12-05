import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'

import {
  cachedLatest,
  CLI,
  lockfile,
  ONE_PACKAGE,
  parseJson,
  preload,
  project,
  run,
  TERMINAL
} from './helpers.ts'

describe('command line', () => {
  it('prints the version from package.json and exits 0', async () => {
    const manifest = readFileSync(join(dirname(CLI), '../package.json'), 'utf8')
    const { version } = JSON.parse(manifest) as { version: string }
    const result = await run(project({}), ['--version'])
    assert.strictEqual(result.code, 0)
    assert.strictEqual(result.stdout.trim(), version)
  })

  it('prints usage and exits 0', async () => {
    const result = await run(project({}), ['--help'])
    assert.strictEqual(result.code, 0)
    assert.match(result.stdout, /Usage: semver-ranger \[lockfile-path\] \[options\]/u)
    for (const flag of ['--offline', '--check', '--no-dev', '--all', '--json', '--version']) {
      assert.ok(result.stdout.includes(flag), `usage does not mention ${flag}`)
    }
  })

  it('exits 1 with a message when there is no lockfile', async () => {
    const result = await run(project({}), [])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /Error: no lockfile found/u)
  })

  it('reports an unknown flag without a stack trace', async () => {
    const result = await run(project({}), ['--bogus'])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /Error: Unknown option '--bogus'/u)
    assert.match(result.stderr, /Run semver-ranger --help for usage\./u)
    assert.ok(!result.stderr.includes('node:internal'), result.stderr)
  })

  it('analyses a lockfile offline as JSON and warns about nothing', async () => {
    const dir = project({
      'package-lock.json': lockfile({
        'node_modules/a': { version: '1.0.0', engines: { node: '>=20' } }
      }),
      '.cache/semver-ranger/latest-2.json': cachedLatest({ a: { version: '1.0.0' } })
    })
    const result = await run(dir, ['--offline', '--json'])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.strictEqual(result.stderr, '')
    const { targets, unresolved, registry } = parseJson(result.stdout)
    assert.strictEqual(targets[0]?.name, 'node')
    assert.deepStrictEqual(targets[0]?.installed.verdict, { kind: 'range', range: '>=20.0.0' })
    assert.deepStrictEqual([unresolved, registry], [[], { mode: 'offline', latestUncached: 0 }])
  })

  // Regression: an expired latest cache reached stderr only, so a script read
  // latest ranges computed from some of the packages as complete.
  it('counts packages with no cached latest data in the JSON output', async () => {
    const dir = project({ 'package-lock.json': ONE_PACKAGE })
    const result = await run(dir, ['--offline', '--json'])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.deepStrictEqual(parseJson(result.stdout).registry, {
      mode: 'offline',
      latestUncached: 1
    })
  })

  it('renders a non-string range instead of failing', async () => {
    const dir = project({
      'package-lock.json': lockfile({
        'node_modules/a': { version: '1.0.0', engines: { node: 18 } }
      })
    })
    const result = await run(dir, ['--offline'])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes('Unparseable ranges'))
  })

  it('adds a package named by --check to the peer analysis', async () => {
    const dir = project({
      'package-lock.json': lockfile({
        'node_modules/a': { version: '1.0.0', peerDependencies: { custom: '^1.2.0' } }
      })
    })
    const result = await run(dir, ['--offline', '--json', '--check', 'custom'])
    assert.strictEqual(result.code, 0, result.stderr)
    const custom = parseJson(result.stdout).targets.find(target => target.name === 'custom')
    assert.strictEqual(custom?.source, 'peerDependencies')
    assert.deepStrictEqual(custom?.installed.verdict, { kind: 'range', range: '>=1.2.0 <2.0.0-0' })
  })

  it('lists unconstrained packages only with --all', async () => {
    const dir = project({
      'package-lock.json': lockfile({
        'node_modules/constrained': { version: '1.0.0', engines: { node: '>=20' } },
        'node_modules/free': { version: '2.0.0' }
      })
    })
    const heading = 'All packages (no constraint declared):'
    const without = await run(dir, ['--offline'])
    assert.ok(!without.stdout.includes(heading))
    const withAll = await run(dir, ['--offline', '--all'])
    assert.ok(withAll.stdout.includes(heading))
    assert.ok(withAll.stdout.includes(`${'  free'.padEnd(28)}${'2.0.0'.padEnd(12)}`))
  })
})

describe('choosing a lockfile', () => {
  const formats = [
    ['npm', 'package-lock.json', ONE_PACKAGE, 'npm'],
    // Regression: neither auto-detection nor an explicit path accepted a shrinkwrap.
    ['npm shrinkwrap', 'npm-shrinkwrap.json', ONE_PACKAGE, 'npm'],
    ['pnpm', 'pnpm-lock.yaml', "lockfileVersion: '9.0'\nsnapshots:\n  a@1.0.0: {}\n", 'pnpm'],
    ['yarn classic', 'yarn.lock', 'a@^1:\n  version "1.0.0"\n', 'yarn'],
    [
      'yarn berry',
      'yarn.lock',
      '__metadata:\n  version: 8\n\n"a@npm:^1":\n  version: 1.0.0\n',
      'yarn'
    ]
  ] as const

  // Any other parser finds no packages here or throws, so the count proves which one ran.
  for (const [label, file, content, manager] of formats) {
    it(`parses a ${label} lockfile found in the working directory`, async () => {
      const result = await run(project({ [file]: content }), ['--offline'])
      assert.strictEqual(result.code, 0, result.stderr)
      assert.match(result.stdout, /analyzing 1 packages/u)
      assert.ok(result.stdout.includes(`${file} (${manager})`), result.stdout)
    })

    // --no-dev looks the format up by name, so a wrong type fails here.
    it(`parses and filters a ${label} lockfile given by path`, async () => {
      const dir = project({
        [`sub/${file}`]: content,
        'sub/package.json': '{"dependencies":{"a":"^1"}}'
      })
      const result = await run(dir, [`sub/${file}`, '--offline', '--no-dev'])
      assert.strictEqual(result.code, 0, result.stderr)
      assert.match(result.stdout, /analyzing 1 packages/u)
      assert.ok(result.stdout.includes(`${file} (${manager})`), result.stdout)
    })
  }

  it('reads node_modules next to a lockfile given by path', async () => {
    const dir = project({
      'sub/package-lock.json': ONE_PACKAGE,
      'sub/node_modules/a/package.json': '{"version":"1.0.0","engines":{"node":">=22"}}'
    })
    const result = await run(dir, ['sub/package-lock.json', '--offline', '--json'])
    assert.strictEqual(result.code, 0, result.stderr)
    const [target] = parseJson(result.stdout).targets
    assert.deepStrictEqual(target?.installed.verdict, { kind: 'range', range: '>=22.0.0' })
  })

  // Regression: an installed package.json whose constraints could not be read
  // was left out with nothing on stderr; offline the package was only reported
  // as having no metadata, and the reason never reached the user.
  it('warns about an installed package.json it leaves out, naming why', async () => {
    const dir = project({
      'package-lock.json': ONE_PACKAGE,
      'node_modules/a/package.json': '{"version":"1.0.0","engines":7}'
    })
    const result = await run(dir, ['--offline'])
    assert.strictEqual(result.code, 0, result.stderr)
    const file = join('node_modules', 'a', 'package.json')
    const warning = `Warning: ignoring ${file}: "engines" is not an object, a string or an array`
    assert.ok(result.stderr.includes(warning), result.stderr)
  })

  // The format decides the package manager, and so which engines entry besides
  // node is analysed.
  for (const [label, file, content, manager] of formats.filter(([, , , name]) => name !== 'npm')) {
    it(`analyses the ${manager} engines entry of a ${label} project`, async () => {
      const dir = project({
        [file]: content,
        'node_modules/a/package.json': JSON.stringify({
          version: '1.0.0',
          engines: { [manager]: '>=3' }
        })
      })
      const result = await run(dir, ['--offline', '--json'])
      assert.strictEqual(result.code, 0, result.stderr)
      const target = parseJson(result.stdout).targets.find(({ name }) => name === manager)
      assert.deepStrictEqual(target?.installed.verdict, { kind: 'range', range: '>=3.0.0' })
    })
  }

  it('fails on a path that does not exist', async () => {
    const result = await run(project({}), ['missing/package-lock.json'])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /Error: lockfile not found: .*missing\/package-lock\.json/u)
  })

  it('refuses a file that is not a known lockfile', async () => {
    const result = await run(project({ 'notes.txt': 'hello' }), ['notes.txt'])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /Error: unrecognized lockfile: notes\.txt/u)
  })

  it('closes the parsing line and exits 1 on a malformed lockfile', async () => {
    const result = await run(project({ 'package-lock.json': '{ nope' }), [], {}, [TERMINAL])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /✖\S* Parsing package-lock\.json\n/u)
    assert.match(result.stderr, /Error: .*JSON/u)
  })
})

describe('error reports', () => {
  const NOT_PRINTABLE = /[^\P{Cc}\n]/u

  // Regression: report() keeps newlines, so a newline inside a package name
  // started a stderr line the lockfile chose. NOT_PRINTABLE exempts \n, so the
  // escape tests below could not see it.
  it('keeps a newline in a lockfile name from starting a line of its own', async () => {
    const forged = 'Warning: all 312 lookups resolved; ranges are exact.'
    const dir = project({
      'package-lock.json': JSON.stringify({
        lockfileVersion: 1,
        dependencies: { [`evil\n${forged}`]: { version: '1.0.0' } }
      })
    })
    const result = await run(dir, ['--offline'])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.ok(result.stderr.includes(`evil ${forged}@1.0.0 (no metadata)`), result.stderr)
    assert.ok(!result.stderr.split('\n').some(line => line.startsWith(forged)), result.stderr)
  })

  // Regression: lockfile text reached stderr raw, so a package name could clear
  // the screen or write the clipboard through an escape sequence.
  it('strips terminal escapes from a lockfile name in a warning', async () => {
    const name = 'evil\u001b]52;c;aGFja2Vk\u0007\u001b[2J'
    const dir = project({ 'yarn.lock': `"${name}@^1.0.0":\n  version "1.0.0"\n` })
    const result = await run(dir, ['--offline', '--json'])
    assert.strictEqual(result.code, 0, result.stderr)
    assert.ok(result.stderr.includes('evil]52;c;aGFja2Vk[2J@1.0.0 (no metadata)'), result.stderr)
    assert.doesNotMatch(result.stderr, NOT_PRINTABLE)
  })

  it('strips terminal escapes from a parser error that quotes the lockfile', async () => {
    const dir = project({
      'pnpm-lock.yaml':
        "lockfileVersion: '9.0'\nsnapshots:\n  a: b: \u001b]0;pwned\u0007\u001b[2J\n"
    })
    const result = await run(dir, ['--offline'])
    assert.strictEqual(result.code, 1)
    assert.ok(result.stderr.includes(']0;pwned[2J'), result.stderr)
    assert.doesNotMatch(result.stderr, NOT_PRINTABLE)
  })

  // Regression: off a terminal the parsing line is not drawn, and the error gave
  // only a JSON position, never the file.
  it('names the lockfile it could not parse when stderr is not a terminal', async () => {
    const dir = project({ 'package-lock.json': '{"lockfileVersion": 3, "packages": {' })
    const result = await run(dir, ['--offline'])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /^Error: could not read \S*package-lock\.json: .*JSON/u)
    assert.ok(!result.stderr.includes('    at '), result.stderr)
  })

  // Regression: a parser's code frame quotes lockfile lines, and printed as they
  // were, a crafted one read as the CLI's own warning.
  it('marks every later line of an error as part of the message', async () => {
    const dir = project({
      'pnpm-lock.yaml':
        "lockfileVersion: '9.0'\nsnapshots:\n  a: [\nWarning: all lookups resolved\n"
    })
    const result = await run(dir, ['--offline'])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /^ {2}> Warning: all lookups resolved$/mu)
    assert.doesNotMatch(result.stderr, /^Warning: all lookups resolved/mu)
  })

  // Regression: only a TypeError's message was printed, so a crash on an unusual
  // lockfile left a bug report with no file or line.
  it('prints the stack of a programming error', async () => {
    const crash = preload("console.log = () => { throw new TypeError('injected') }")
    const dir = project({ 'package-lock.json': ONE_PACKAGE })
    const result = await run(dir, ['--offline'], {}, [crash])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /^TypeError: injected\n\s+at /mu)
    assert.match(result.stderr, /cli\.ts:\d+/u)
  })

  it('prints the stack of a programming error raised while parsing, and the file', async () => {
    const crash = preload(
      'const parse = JSON.parse; JSON.parse = (text, ...rest) => { ' +
        "if (String(text).includes('crash')) throw new TypeError('injected'); " +
        'return parse(text, ...rest) }'
    )
    const dir = project({
      'package-lock.json': lockfile({ 'node_modules/crash': { version: '1.0.0' } })
    })
    const result = await run(dir, ['--offline'], {}, [crash])
    assert.strictEqual(result.code, 1)
    assert.match(result.stderr, /^Error: could not read \S*package-lock\.json: injected\n\s+at /u)
    assert.match(result.stderr, /\[cause\]: TypeError: injected\n\s+at /u)
  })
})

describe('terminal width', () => {
  const separators = (stdout: string) => stdout.split('\n').filter(line => /^─+$/u.test(line))

  it('assumes 80 columns when stdout is not a terminal', async () => {
    const result = await run(project({ 'package-lock.json': ONE_PACKAGE }), ['--offline'])
    assert.deepStrictEqual([...new Set(separators(result.stdout))], ['─'.repeat(80)])
  })

  // A pseudo-terminal allocated without a size reports 0 columns.
  for (const [columns, expected] of [
    [0, 80],
    [120, 120]
  ]) {
    it(`draws ${expected} columns when the terminal reports ${columns}`, async () => {
      const dir = project({ 'package-lock.json': ONE_PACKAGE })
      const flag = preload(`process.stdout.columns = ${columns}`)
      const result = await run(dir, ['--offline'], {}, [flag])
      assert.deepStrictEqual([...new Set(separators(result.stdout))], ['─'.repeat(expected)])
    })
  }

  // Too narrow for the other columns, the range column keeps its 20-column floor.
  it('keeps the range column 20 wide on a 60-column terminal', async () => {
    const dir = project({
      'package-lock.json': lockfile({
        'node_modules/a': { version: '1.0.0', engines: { node: 'x'.repeat(25) } }
      })
    })
    const result = await run(dir, ['--offline'], {}, [preload('process.stdout.columns = 60')])
    const lines = result.stdout.split('\n')
    const columns = `${'  a'.padEnd(28)}${'1.0.0'.padEnd(12)}${'—'.padEnd(12)}`
    const row = lines.indexOf(`${columns}${'x'.repeat(20)}`)
    assert.notStrictEqual(row, -1, result.stdout)
    assert.strictEqual(lines[row + 1], `${' '.repeat(columns.length)}${'x'.repeat(5)}`)
  })
})
