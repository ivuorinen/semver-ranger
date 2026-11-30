import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  filterDevPackages,
  filterReadsManifest,
  filtersAfterRegistry
} from '../../src/graph/index.ts'
import { parsePnpmLockfile } from '../../src/parsers/pnpm.ts'
import type { LockfileType } from '../../src/types.ts'
import { kept, project } from './helpers.ts'

describe('what each format needs before it can filter', () => {
  const types: LockfileType[] = ['npm', 'pnpm', 'yarn-classic', 'yarn-berry']

  // Regression: the CLI hard-coded this; it belongs beside the format dispatch.
  it('filters only Yarn Classic after the registry pass, as yarn.lock records no peers', () => {
    assert.deepStrictEqual(types.filter(filtersAfterRegistry), ['yarn-classic'])
  })

  // Regression: --no-dev demanded package.json for npm and pnpm too.
  it('reads package.json only for the Yarn formats', () => {
    assert.deepStrictEqual(types.filter(filterReadsManifest), ['yarn-classic', 'yarn-berry'])
  })
})

describe('filterDevPackages on npm lockfiles', () => {
  const lock = (packages: Record<string, unknown>): string =>
    JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'root' }, ...packages } })

  it('removes the entries npm flags as dev and keeps the rest', () => {
    const content = lock({
      'node_modules/prod': { version: '1.0.0' },
      'node_modules/tool': { version: '1.0.0', dev: true }
    })
    assert.deepStrictEqual(kept(['prod@1.0.0', 'tool@1.0.0'], content, 'npm'), ['prod@1.0.0'])
  })

  it('reads the flag at every depth of a v1 tree', () => {
    const content = JSON.stringify({
      lockfileVersion: 1,
      dependencies: {
        prod: { version: '1.0.0' },
        tool: {
          version: '1.0.0',
          dev: true,
          dependencies: { inner: { version: '2.0.0', dev: true } }
        }
      }
    })
    assert.deepStrictEqual(kept(['prod@1.0.0', 'tool@1.0.0', 'inner@2.0.0'], content, 'npm'), [
      'prod@1.0.0'
    ])
  })

  it('keeps optional, peer and dev-or-optional entries, which production installs', () => {
    const content = lock({
      'node_modules/a': { version: '1.0.0', optional: true },
      'node_modules/b': { version: '1.0.0', peer: true },
      'node_modules/c': { version: '1.0.0', devOptional: true }
    })
    const all = ['a@1.0.0', 'b@1.0.0', 'c@1.0.0']
    assert.deepStrictEqual(kept(all, content, 'npm'), all)
  })

  it('removes a dev-only nested version and keeps the production one', () => {
    const content = lock({
      'node_modules/foo': { version: '1.0.0' },
      'node_modules/tool/node_modules/foo': { version: '2.0.0', dev: true }
    })
    assert.deepStrictEqual(kept(['foo@1.0.0', 'foo@2.0.0'], content, 'npm'), ['foo@1.0.0'])
  })

  it('keeps a version installed both as a dev copy and a production copy', () => {
    const content = lock({
      'node_modules/a/node_modules/foo': { version: '1.0.0' },
      'node_modules/tool/node_modules/foo': { version: '1.0.0', dev: true }
    })
    assert.deepStrictEqual(kept(['foo@1.0.0'], content, 'npm'), ['foo@1.0.0'])
  })

  it('matches an alias through its real package', () => {
    const content = lock({ 'node_modules/nick': { name: 'real', version: '1.0.0', dev: true } })
    assert.deepStrictEqual(kept(['real@1.0.0'], content, 'npm'), [])
  })

  it('keeps a package the lockfile does not mention', () => {
    assert.deepStrictEqual(kept(['ghost@1.0.0'], lock({}), 'npm'), ['ghost@1.0.0'])
  })
})

describe('filterDevPackages on pnpm lockfiles', () => {
  const v9 = (importers: string, snapshots: string): string =>
    `lockfileVersion: '9.0'\nimporters:\n${importers}\nsnapshots:\n${snapshots}\n`

  it('walks production and dev roots through their dependencies', () => {
    const content = v9(
      `  .:
    dependencies:
      prod: {specifier: ^1, version: 1.0.0}
    devDependencies:
      tool: {specifier: ^1, version: 1.0.0}`,
      `  prod@1.0.0:
    dependencies:
      shared: 1.0.0
  tool@1.0.0:
    dependencies:
      shared: 1.0.0
      transitive: 1.0.0
  shared@1.0.0: {}
  transitive@1.0.0: {}`
    )
    const all = ['prod@1.0.0', 'shared@1.0.0', 'tool@1.0.0', 'transitive@1.0.0']
    assert.deepStrictEqual(kept(all, content, 'pnpm'), ['prod@1.0.0', 'shared@1.0.0'])
  })

  it('reads a v6 lockfile with the root blocks at the top level', () => {
    const content = `lockfileVersion: '6.0'
dependencies:
  prod: {specifier: ^1, version: 1.0.0}
devDependencies:
  nick: {specifier: npm:real@1, version: /real@1.0.0}
  tool: {specifier: ^1, version: 1.0.0}
packages:
  /prod@1.0.0:
    dependencies:
      shared: 1.0.0
  /tool@1.0.0:
    dependencies:
      shared: 1.0.0
      transitive: 1.0.0
  /real@1.0.0: {}
  /shared@1.0.0: {}
  /transitive@1.0.0: {}
`
    const all = ['prod@1.0.0', 'real@1.0.0', 'shared@1.0.0', 'tool@1.0.0', 'transitive@1.0.0']
    assert.deepStrictEqual(kept(all, content, 'pnpm'), ['prod@1.0.0', 'shared@1.0.0'])
  })

  // Regression: optional dependencies were never followed, so these were reachable from nothing.
  it('counts optional dependencies of the root and of packages as production', () => {
    const content = v9(
      `  .:
    optionalDependencies:
      opt: {specifier: ^1, version: 1.0.0}
    devDependencies:
      tool: {specifier: ^1, version: 1.0.0}`,
      `  opt@1.0.0:
    optionalDependencies:
      inner: 1.0.0
  tool@1.0.0:
    dependencies:
      inner: 1.0.0
  inner@1.0.0: {}`
    )
    assert.deepStrictEqual(kept(['opt@1.0.0', 'inner@1.0.0', 'tool@1.0.0'], content, 'pnpm'), [
      'opt@1.0.0',
      'inner@1.0.0'
    ])
  })

  it('walks every workspace importer', () => {
    const content = v9(
      `  .: {}
  packages/a:
    dependencies:
      ms: {specifier: ^2, version: 2.1.3}
      sibling: {specifier: workspace:*, version: link:../sibling}
    devDependencies:
      debug: {specifier: ^4, version: 4.3.7}`,
      `  ms@2.1.3: {}
  debug@4.3.7: {}`
    )
    assert.deepStrictEqual(kept(['ms@2.1.3', 'debug@4.3.7'], content, 'pnpm'), ['ms@2.1.3'])
  })

  // Regression: a dev alias never matched, because the importer key is not the real name.
  it('follows an aliased root to the package it names', () => {
    const content = v9(
      `  .:
    devDependencies:
      nick: {specifier: npm:real@1, version: real@1.0.0}`,
      '  real@1.0.0: {}'
    )
    assert.deepStrictEqual(kept(['real@1.0.0'], content, 'pnpm'), [])
  })

  it('tells versions of one package apart', () => {
    const content = v9(
      `  .:
    dependencies:
      foo: {specifier: ^1, version: 1.0.0}
    devDependencies:
      tool: {specifier: ^1, version: 1.0.0}`,
      `  foo@1.0.0: {}
  foo@2.0.0: {}
  tool@1.0.0:
    dependencies:
      foo: 2.0.0`
    )
    assert.deepStrictEqual(kept(['foo@1.0.0', 'foo@2.0.0'], content, 'pnpm'), ['foo@1.0.0'])
  })

  it('tells peer-resolved variants of one package apart', () => {
    const content = v9(
      `  .:
    dependencies:
      a: {specifier: ^1, version: 1.0.0(b@1.0.0)}
    devDependencies:
      tool: {specifier: ^1, version: 1.0.0}`,
      `  a@1.0.0(b@1.0.0):
    dependencies:
      b: 1.0.0
  a@1.0.0(b@2.0.0):
    dependencies:
      b: 2.0.0
  b@1.0.0: {}
  b@2.0.0: {}
  tool@1.0.0:
    dependencies:
      a: 1.0.0(b@2.0.0)`
    )
    assert.deepStrictEqual(kept(['a@1.0.0', 'b@1.0.0', 'b@2.0.0'], content, 'pnpm'), [
      'a@1.0.0',
      'b@1.0.0'
    ])
  })

  // Regression: the @ in the URL was parsed as a name separator, inventing a package.
  it('follows a dependency whose reference is a URL containing @', () => {
    const url = 'https://r.example/pkg@1.tgz'
    const content = v9(
      `  .:
    devDependencies:
      dep: {specifier: '${url}', version: '${url}'}`,
      `  'dep@${url}':
    dependencies:
      inner: 1.0.0
  inner@1.0.0: {}`
    )
    // Parsed rather than built with pkg(), which splits at the last @: the filter
    // joins name and version back together, so a wrong boundary would still match.
    const packages = parsePnpmLockfile(content)
    assert.deepStrictEqual(
      packages.map(({ name, version }) => [name, version]),
      [
        ['dep', url],
        ['inner', '1.0.0']
      ]
    )
    assert.deepStrictEqual(filterDevPackages(packages, project(), content, 'pnpm'), [])
  })

  it('tolerates an entry with no body, a key with no version and a null reference', () => {
    const content = v9(
      `  .:
    devDependencies:
      tool: {specifier: ^1, version: 1.0.0}
      nothing: null`,
      `  tool@1.0.0:
  no-version: {}`
    )
    assert.deepStrictEqual(kept(['tool@1.0.0', 'other@1.0.0'], content, 'pnpm'), ['other@1.0.0'])
  })

  // Regression: String() called the reference's own toString, and this YAML
  // leaves none, so --no-dev crashed with a stack trace.
  it('skips a reference that is a mapping without a version or a usable toString', () => {
    const content = v9(
      `  .:
    devDependencies:
      tool: {specifier: ^1, version: 1.0.0}
      odd: {toString: null}
      odder: {specifier: ^1, version: {toString: null}}`,
      '  tool@1.0.0: {}'
    )
    assert.deepStrictEqual(kept(['tool@1.0.0', 'other@1.0.0'], content, 'pnpm'), ['other@1.0.0'])
  })

  it('reads a lockfile with no packages', () => {
    assert.deepStrictEqual(kept(['a@1.0.0'], "lockfileVersion: '9.0'\n", 'pnpm'), ['a@1.0.0'])
  })

  it('stops at a dependency cycle', { timeout: 5000 }, () => {
    const content = v9(
      `  .:
    devDependencies:
      a: {specifier: ^1, version: 1.0.0}`,
      `  a@1.0.0:
    dependencies:
      b: 1.0.0
  b@1.0.0:
    dependencies:
      a: 1.0.0`
    )
    assert.deepStrictEqual(kept(['a@1.0.0', 'b@1.0.0'], content, 'pnpm'), [])
  })

  it('walks the lockfile that follows the env document pnpm 11+ writes first', () => {
    const content = `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm: {specifier: 12.6.0, version: 12.6.0}
snapshots:
  pnpm@12.6.0: {}
---
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      ms: {specifier: 2.1.3, version: 2.1.3}
    devDependencies:
      tool: {specifier: ^1, version: 1.0.0}
snapshots:
  ms@2.1.3: {}
  tool@1.0.0: {}
`
    assert.deepStrictEqual(kept(['ms@2.1.3', 'tool@1.0.0'], content, 'pnpm'), ['ms@2.1.3'])
  })

  // Regression: v6 keys these by source, so the walk ended at them and lost what they need.
  it('walks through v6 packages keyed by their git or directory source', () => {
    const content = `lockfileVersion: '6.0'
dependencies:
  localdep: {specifier: file:../localdep, version: file:../localdep}
  is-number: {specifier: github:me/is-number, version: github.com/me/is-number/98e8ff1}
devDependencies:
  tool: {specifier: ^1, version: 1.0.0}
packages:
  file:../localdep:
    name: localdep
    dependencies:
      ms: 2.1.3
  github.com/me/is-number/98e8ff1:
    name: is-number
    version: 7.0.0
    dependencies:
      kind: 1.0.0
  /kind@1.0.0: {}
  /ms@2.1.3: {}
  /tool@1.0.0:
    dependencies:
      kind: 1.0.0
      ms: 2.1.3
`
    const all = ['localdep@file:../localdep', 'is-number@7.0.0', 'kind@1.0.0', 'ms@2.1.3']
    assert.deepStrictEqual(kept([...all, 'tool@1.0.0'], content, 'pnpm'), all)
  })

  // Regression: the list named a v9 git package by its real version, the walk must too.
  it('removes a dev-only v9 git package under the version its entry records', () => {
    const url = 'https://codeload.github.com/me/is-number/tar.gz/98e8ff1'
    const content = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      prod: {specifier: ^1, version: 1.0.0}
    devDependencies:
      is-number: {specifier: github:me/is-number, version: ${url}}
packages:
  is-number@${url}:
    version: 7.0.0
snapshots:
  is-number@${url}: {}
  prod@1.0.0: {}
`
    const ids = ['prod@1.0.0', 'is-number@7.0.0']
    assert.deepStrictEqual(kept(ids, content, 'pnpm'), ['prod@1.0.0'])
  })
})
