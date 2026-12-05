import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, before, after } from 'node:test'
import { resolveLocal, type IgnoredManifest } from '../../src/registry/local.ts'
import type { Package } from '../../src/types.ts'

const tmpBase = mkdtempSync(join(tmpdir(), 'semver-ranger-local-'))

after(() => {
  rmSync(tmpBase, { recursive: true, force: true })
})

describe('resolveLocal', () => {
  before(() => {
    mkdirSync(join(tmpBase, 'node_modules/express'), { recursive: true })
    writeFileSync(
      join(tmpBase, 'node_modules/express/package.json'),
      JSON.stringify({
        name: 'express',
        version: '4.18.2',
        engines: { node: '>= 0.10.0' },
        peerDependencies: { 'some-peer': '^1.0.0' }
      })
    )
    mkdirSync(join(tmpBase, 'node_modules/@types/node'), { recursive: true })
    writeFileSync(
      join(tmpBase, 'node_modules/@types/node/package.json'),
      JSON.stringify({ name: '@types/node', version: '20.0.0', engines: { node: '>=20' } })
    )
  })

  it('resolves engines and peerDependencies from node_modules', () => {
    const result = resolveLocal([{ name: 'express', version: '4.18.2' }], tmpBase).packages
    assert.strictEqual(result[0].engines?.node, '>= 0.10.0')
    assert.strictEqual(result[0].peerDependencies?.['some-peer'], '^1.0.0')
    assert.strictEqual(result[0].hasMetadata, true)
  })

  // A package that is not installed is ordinary, so it is not reported.
  it('leaves a package that is not installed unchanged, and reports nothing', () => {
    const missing = { name: 'missing-pkg', version: '1.0.0' }
    assert.deepStrictEqual(resolveLocal([missing], tmpBase), { packages: [missing], ignored: [] })
  })

  it('resolves scoped packages', () => {
    const result = resolveLocal([{ name: '@types/node', version: '20.0.0' }], tmpBase).packages
    assert.deepStrictEqual(result[0].engines, { node: '>=20' })
  })

  it('keeps lockfile data the installed manifest does not declare', () => {
    const dir = join(tmpBase, 'sparse')
    mkdirSync(join(dir, 'node_modules', 'sparse'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'sparse', 'package.json'), '{"version":"1.0.0"}')
    const engines = { node: '>=1' }
    const peerDependencies = { other: '^2' }
    const [pkg] = resolveLocal(
      [{ name: 'sparse', version: '1.0.0', engines, peerDependencies }],
      dir
    ).packages
    assert.deepStrictEqual(pkg.engines, engines)
    assert.deepStrictEqual(pkg.peerDependencies, peerDependencies)
  })
})

describe('resolveLocal version matching', () => {
  // Regression: node_modules holds one hoisted copy per name, but a lockfile may
  // list several versions — the hoisted manifest must not be applied to all.
  it('does not apply the hoisted manifest to a different version', () => {
    const dir = join(tmpBase, 'hoist')
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(dir, 'node_modules', 'foo'), { recursive: true })
    writeFileSync(
      join(dir, 'node_modules', 'foo', 'package.json'),
      JSON.stringify({ name: 'foo', version: '3.0.0', engines: { node: '>=20' } })
    )

    const resolved = resolveLocal(
      [
        { name: 'foo', version: '3.0.0' },
        { name: 'foo', version: '1.0.0' }
      ],
      dir
    ).packages

    assert.deepStrictEqual(resolved[0].engines, { node: '>=20' })
    assert.strictEqual(typeof resolved[1].engines, 'undefined')
    rmSync(dir, { recursive: true, force: true })
  })

  it('still applies a manifest that declares no version', () => {
    const dir = join(tmpBase, 'nover')
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(dir, 'node_modules', 'bar'), { recursive: true })
    writeFileSync(
      join(dir, 'node_modules', 'bar', 'package.json'),
      JSON.stringify({ name: 'bar', engines: { node: '>=18' } })
    )

    const resolved = resolveLocal([{ name: 'bar', version: '1.0.0' }], dir).packages
    assert.deepStrictEqual(resolved[0].engines, { node: '>=18' })
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('resolveLocal aliases', () => {
  // Regression: local resolution looked up the registry name instead of the
  // installed alias, so node_modules/real was read for a package under nick.
  it('reads an aliased package from the directory it is installed under', () => {
    const dir = join(tmpBase, 'alias')
    mkdirSync(join(dir, 'node_modules', 'nick'), { recursive: true })
    writeFileSync(
      join(dir, 'node_modules', 'nick', 'package.json'),
      JSON.stringify({ version: '1.0.0', engines: { node: '>=20' } })
    )
    const [pkg] = resolveLocal([{ name: 'real', version: '1.0.0', alias: 'nick' }], dir).packages
    assert.deepStrictEqual(pkg.engines, { node: '>=20' })
    assert.strictEqual(pkg.hasMetadata, true)
  })
})

describe('resolveLocal manifest validation', () => {
  const ODD = join('node_modules', 'odd', 'package.json')
  const OLD = join('node_modules', 'old', 'package.json')

  /**
   * Installs `odd` with the given package.json text and resolves `odd@1.0.0`.
   * @param {string} label The test directory's name.
   * @param {string} content The package.json text.
   * @returns {{packages: Package[], ignored: IgnoredManifest[]}} What resolveLocal returned.
   */
  function resolveOdd(
    label: string,
    content: string
  ): { packages: Package[]; ignored: IgnoredManifest[] } {
    const dir = join(tmpBase, label)
    mkdirSync(join(dir, 'node_modules', 'odd'), { recursive: true })
    writeFileSync(join(dir, ODD), content)
    return resolveLocal([{ name: 'odd', version: '1.0.0' }], dir)
  }

  // Regression: `[]` passed the version check and marked the package as having
  // metadata, so offline its unknown constraints went unreported. Left out, it
  // was then left out without a word, which no-silent-degradation forbids.
  for (const [label, content] of [
    ['an array', '[]'],
    ['a string', '"1.0.0"'],
    ['null', 'null']
  ] as const) {
    it(`ignores and reports a manifest that is ${label}`, () => {
      assert.deepStrictEqual(resolveOdd(`not-object-${label.replace(/\W/gu, '')}`, content), {
        packages: [{ name: 'odd', version: '1.0.0' }],
        ignored: [{ file: ODD, error: 'not a JSON object' }]
      })
    })
  }

  // Regression: a package.json that exists but does not parse was left out with
  // nothing on stderr, as if the package were not installed.
  it('ignores and reports a manifest that is not JSON', () => {
    const { packages, ignored } = resolveOdd('not-json', '{"version":')
    assert.deepStrictEqual(packages, [{ name: 'odd', version: '1.0.0' }])
    assert.strictEqual(ignored.length, 1)
    assert.strictEqual(ignored[0]?.file, ODD)
    assert.match(ignored[0]?.error ?? '', /JSON/u)
  })

  /**
   * Installs `old@1.0.0` with the given manifest fields and resolves the given
   * packages, by default `old@1.0.0` recorded with a peer on `other`.
   * @param {string} label The test directory's name.
   * @param {Object} fields The manifest's fields beside its version.
   * @param {Package[]} packages The packages to resolve.
   * @returns {{packages: Package[], ignored: IgnoredManifest[]}} What resolveLocal returned.
   */
  function resolveOld(
    label: string,
    fields: object,
    packages: Package[] = [{ name: 'old', version: '1.0.0', peerDependencies: { other: '^2' } }]
  ): { packages: Package[]; ignored: IgnoredManifest[] } {
    const dir = join(tmpBase, label)
    mkdirSync(join(dir, 'node_modules', 'old'), { recursive: true })
    writeFileSync(join(dir, OLD), JSON.stringify({ version: '1.0.0', ...fields }))
    return resolveLocal(packages, dir)
  }

  // Regression: a constraint string, as old manifests declare one, was copied in
  // as-is, so a --check target such as `length` read 1 from `"x"`, reported as
  // the unparseable range "not a string: 1". It is now read as a map.
  it('reads installed constraint fields given as strings', () => {
    const { packages, ignored } = resolveOld('string-fields', {
      engines: 'node >=0.8',
      peerDependencies: 'x'
    })
    assert.deepStrictEqual(packages[0]?.engines, { node: '>=0.8' })
    assert.deepStrictEqual(packages[0]?.peerDependencies, { x: '*' })
    assert.deepStrictEqual(ignored, [])
  })

  // Regression: a manifest whose constraint field could not be read was left
  // out with nothing on stderr, so the reason never reached the user.
  it('ignores and reports a manifest whose constraint field cannot be read', () => {
    assert.deepStrictEqual(resolveOld('unreadable-field', { engines: 7 }), {
      packages: [{ name: 'old', version: '1.0.0', peerDependencies: { other: '^2' } }],
      ignored: [{ file: OLD, error: '"engines" is not an object, a string or an array' }]
    })
  })

  // The hoisted copy is read once per lockfile entry of its name.
  it('reports a manifest once, however many entries read it', () => {
    const old = { name: 'old', version: '1.0.0' }
    const { ignored } = resolveOld('unreadable-once', { engines: 7 }, [old, old])
    assert.deepStrictEqual(
      ignored.map(({ file }) => file),
      [OLD]
    )
  })

  // Entries of another version never use the hoisted copy, so it is no loss to them.
  it('does not report the manifest of another version', () => {
    const other = { name: 'old', version: '2.0.0' }
    assert.deepStrictEqual(resolveOld('unreadable-other', { engines: 7 }, [other]), {
      packages: [other],
      ignored: []
    })
  })
})
