import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { kept, project } from './helpers.ts'

describe('filterDevPackages on yarn berry lockfiles', () => {
  const lockOf = (...entries: string[]): string =>
    `__metadata:\n  version: 8\n\n${entries.join('\n')}`
  const entry = (key: string, version: string, deps: Record<string, string> = {}): string => {
    const lines = Object.entries(deps).map(([name, range]) => `    ${name}: "${range}"`)
    const block = lines.length > 0 ? `  dependencies:\n${lines.join('\n')}\n` : ''
    return `"${key}":\n  version: ${version}\n${block}`
  }
  const workspace = (name: string, path: string, deps: Record<string, string>): string => {
    const block = Object.entries(deps)
      .map(([dep, range]) => `    ${dep}: "${range}"`)
      .join('\n')
    const descriptor = `${name}@workspace:${path}`
    return (
      `"${descriptor}":\n  version: 0.0.0-use.local\n  resolution: "${descriptor}"\n` +
      `  dependencies:\n${block}\n`
    )
  }

  it('sorts a workspace entry by package.json, because it merges dev dependencies', () => {
    const content = lockOf(
      workspace('root', '.', { prod: 'npm:^1', tool: 'npm:^1' }),
      entry('prod@npm:^1', '1.0.0', { shared: 'npm:^1' }),
      entry('tool@npm:^1', '1.0.0', { shared: 'npm:^1', transitive: 'npm:^1' }),
      entry('shared@npm:^1', '1.0.0'),
      entry('transitive@npm:^1', '1.0.0')
    )
    const dir = project({
      'package.json': { dependencies: { prod: '^1' }, devDependencies: { tool: '^1' } }
    })
    const all = ['prod@1.0.0', 'shared@1.0.0', 'tool@1.0.0', 'transitive@1.0.0']
    assert.deepStrictEqual(kept(all, content, 'yarn-berry', dir), ['prod@1.0.0', 'shared@1.0.0'])
  })

  it('matches ranges written without npm:, as before Yarn 4', () => {
    const content = lockOf(
      workspace('root', '.', { tool: '^1' }),
      entry('tool@npm:^1', '1.0.0', { inner: '^1' }),
      entry('inner@npm:^1', '1.0.0')
    )
    const dir = project({ 'package.json': { devDependencies: { tool: '^1' } } })
    assert.deepStrictEqual(kept(['tool@1.0.0', 'inner@1.0.0'], content, 'yarn-berry', dir), [])
  })

  it('reads each member package.json from the path in its resolution', () => {
    const content = lockOf(
      workspace('@me/a', 'packages/a', { ms: 'npm:^2', debug: 'npm:^4' }),
      entry('ms@npm:^2', '2.1.3'),
      entry('debug@npm:^4', '4.3.7')
    )
    const dir = project({
      'packages/a/package.json': { dependencies: { ms: '^2' }, devDependencies: { debug: '^4' } }
    })
    assert.deepStrictEqual(kept(['ms@2.1.3', 'debug@4.3.7'], content, 'yarn-berry', dir), [
      'ms@2.1.3'
    ])
  })

  it('treats a dependency listed as dev and production or optional as production', () => {
    const content = lockOf(
      workspace('root', '.', { both: 'npm:^1', opt: 'npm:^1' }),
      entry('both@npm:^1', '1.0.0'),
      entry('opt@npm:^1', '1.0.0')
    )
    const dir = project({
      'package.json': {
        dependencies: { both: '^1' },
        optionalDependencies: { opt: '^1' },
        devDependencies: { both: '^1', opt: '^1' }
      }
    })
    const all = ['both@1.0.0', 'opt@1.0.0']
    assert.deepStrictEqual(kept(all, content, 'yarn-berry', dir), all)
  })

  // Regression: an unusable member manifest made every dependency production with
  // no message, so --no-dev kept that member's dev constraints.
  it('refuses a workspace whose package.json is missing', () => {
    const content = lockOf(
      workspace('root', '.', { tool: 'npm:^1' }),
      entry('tool@npm:^1', '1.0.0')
    )
    const dir = project()
    assert.throws(
      () => kept(['tool@1.0.0'], content, 'yarn-berry', dir),
      // Compared as text: a temporary directory such as /tmp/build(qa) is not a pattern.
      (err: Error) => err.message === `--no-dev needs a readable package.json in ${dir}`
    )
  })

  // Regression: a member whose package.json held invalid JSON was skipped without a
  // word, so its dev constraints stayed in the production result.
  it('refuses a workspace member whose package.json cannot be parsed', () => {
    const content = lockOf(
      workspace('root', '.', {}),
      workspace('m', 'packages/m', { a: 'npm:^1', d: 'npm:^1' }),
      entry('a@npm:^1', '1.0.0'),
      entry('d@npm:^1', '1.0.0')
    )
    const dir = project({
      'package.json': { workspaces: ['packages/*'] },
      'packages/m/package.json': '{"dependencies":{"a":"^1"},"devDependencies":{"d":"^1"}'
    })
    const prefix = `--no-dev needs a readable package.json in ${join(dir, 'packages', 'm')}: `
    assert.throws(
      () => kept(['a@1.0.0', 'd@1.0.0'], content, 'yarn-berry', dir),
      (err: Error) => err.message.startsWith(prefix)
    )
  })

  it('tells versions of one package apart by descriptor', () => {
    const content = lockOf(
      workspace('root', '.', { foo: 'npm:^1', tool: 'npm:^1' }),
      entry('foo@npm:^1', '1.0.0'),
      entry('foo@npm:^2', '2.0.0'),
      entry('tool@npm:^1', '1.0.0', { foo: 'npm:^2' })
    )
    const dir = project({
      'package.json': { dependencies: { foo: '^1' }, devDependencies: { tool: '^1' } }
    })
    assert.deepStrictEqual(kept(['foo@1.0.0', 'foo@2.0.0'], content, 'yarn-berry', dir), [
      'foo@1.0.0'
    ])
  })

  it('finds every descriptor of a merged key and credits the real package', () => {
    const content = lockOf(
      workspace('root', '.', { nick: 'npm:real@^1' }),
      '"nick@npm:real@^1, real@npm:^1":\n  version: 1.0.0\n  resolution: "real@npm:1.0.0"\n'
    )
    const dir = project({ 'package.json': { devDependencies: { nick: 'npm:real@^1' } } })
    assert.deepStrictEqual(kept(['real@1.0.0'], content, 'yarn-berry', dir), [])
  })

  it('does not treat a workspace dependency as a package', () => {
    const content = lockOf(
      workspace('root', '.', { sibling: 'workspace:*' }),
      '"sibling@workspace:*, sibling@workspace:packages/sibling":\n' +
        '  version: 0.0.0-use.local\n  resolution: "sibling@workspace:packages/sibling"\n'
    )
    const dir = project({
      'package.json': { devDependencies: { sibling: 'workspace:*' } },
      'packages/sibling/package.json': {}
    })
    assert.deepStrictEqual(kept(['sibling@0.0.0-use.local'], content, 'yarn-berry', dir), [
      'sibling@0.0.0-use.local'
    ])
  })

  // Regression: a workspace reference missed every node and fell back by name, so
  // a registry copy of the member's name, needed only by a dev tool, became production.
  it('does not resolve a workspace reference to a registry package of that name', () => {
    const content = lockOf(
      workspace('root', '.', { lib: 'workspace:*', tool: 'npm:^1' }),
      workspace('lib', 'packages/lib', {}),
      entry('lib@npm:^1', '1.0.0'),
      entry('tool@npm:^1', '1.0.0', { lib: 'npm:^1' })
    )
    const dir = project({
      'package.json': {
        dependencies: { lib: 'workspace:*' },
        devDependencies: { tool: '^1' },
        workspaces: ['packages/*']
      },
      'packages/lib/package.json': {}
    })
    assert.deepStrictEqual(kept(['lib@1.0.0', 'tool@1.0.0'], content, 'yarn-berry', dir), [])
  })

  it('reaches nothing for a dependency the lockfile has no entry of that name for', () => {
    const content = lockOf(
      workspace('root', '.', { ghost: 'npm:^1', tool: 'npm:^1' }),
      entry('tool@npm:^1', '1.0.0')
    )
    const dir = project({
      'package.json': { dependencies: { ghost: '^1' }, devDependencies: { tool: '^1' } }
    })
    assert.deepStrictEqual(kept(['tool@1.0.0'], content, 'yarn-berry', dir), [])
  })

  // Regression: debug still asks for ms 2.1.2, which the lockfile no longer has.
  it('follows a dependency that resolutions pinned to another version', () => {
    const content = lockOf(
      workspace('root', '.', { debug: 'npm:4.3.4', send: 'npm:0.18.0' }),
      entry('debug@npm:4.3.4', '4.3.4', { ms: 'npm:2.1.2' }),
      entry('ms@npm:2.1.3', '2.1.3'),
      entry('send@npm:0.18.0', '0.18.0', { ms: 'npm:2.1.3' })
    )
    const dir = project({
      'package.json': {
        dependencies: { debug: '4.3.4' },
        devDependencies: { send: '0.18.0' },
        resolutions: { ms: '2.1.3' }
      }
    })
    const all = ['debug@4.3.4', 'ms@2.1.3', 'send@0.18.0']
    assert.deepStrictEqual(kept(all, content, 'yarn-berry', dir), ['debug@4.3.4', 'ms@2.1.3'])
  })

  // Regression: their keys end in the declaring workspace's locator, so the walk stopped there.
  it('follows file: and portal: dependencies to what they depend on', () => {
    const locator = '::locator=root%40workspace%3A.'
    const content = lockOf(
      workspace('root', '.', { local: 'file:./local', portaled: 'portal:./portaled', tool: '^1' }),
      entry(`local@file:./local${locator}`, '1.0.0', { ms: 'npm:2.1.2' }),
      entry(`portaled@portal:./portaled${locator}`, '0.0.0-use.local', { debug: 'npm:2.6.9' }),
      entry('debug@npm:2.6.9', '2.6.9'),
      entry('ms@npm:2.1.2', '2.1.2'),
      entry('tool@npm:^1', '1.0.0', { debug: 'npm:2.6.9', ms: 'npm:2.1.2' })
    )
    const dir = project({
      'package.json': {
        dependencies: { local: 'file:./local', portaled: 'portal:./portaled' },
        devDependencies: { tool: '^1' }
      }
    })
    const all = ['debug@2.6.9', 'ms@2.1.2', 'tool@1.0.0']
    assert.deepStrictEqual(kept(all, content, 'yarn-berry', dir), ['debug@2.6.9', 'ms@2.1.2'])
  })
})
