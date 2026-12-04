import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { filterDevPackages } from '../../src/graph/index.ts'
import type { Package } from '../../src/types.ts'
import { kept, project } from './helpers.ts'

describe('filterDevPackages on yarn classic lockfiles', () => {
  const entry = (specifier: string, version: string, body = ''): string =>
    `${specifier}:\n  version "${version}"\n${body}\n`
  const manifest = { dependencies: { prod: '^1' }, devDependencies: { tool: '^1' } }

  it('walks production and dev roots through their dependencies', () => {
    const content = [
      entry('prod@^1', '1.0.0', '  dependencies:\n    shared "^1"\n'),
      entry('tool@^1', '1.0.0', '  dependencies:\n    shared "^1"\n    transitive "^1"\n'),
      entry('shared@^1', '1.0.0'),
      entry('transitive@^1', '1.0.0')
    ].join('\n')
    const all = ['prod@1.0.0', 'shared@1.0.0', 'tool@1.0.0', 'transitive@1.0.0']
    const dir = project({ 'package.json': manifest })
    assert.deepStrictEqual(kept(all, content, 'yarn-classic', dir), ['prod@1.0.0', 'shared@1.0.0'])
  })

  // Regression: only `dependencies:` was read, so these looked dev-only.
  it('counts optional dependencies of the root and of packages as production', () => {
    const content = [
      entry('opt@^1', '1.0.0', '  optionalDependencies:\n    inner "^1"\n'),
      entry('tool@^1', '1.0.0', '  dependencies:\n    inner "^1"\n'),
      entry('inner@^1', '1.0.0')
    ].join('\n')
    const dir = project({
      'package.json': { optionalDependencies: { opt: '^1' }, devDependencies: { tool: '^1' } }
    })
    assert.deepStrictEqual(
      kept(['opt@1.0.0', 'inner@1.0.0', 'tool@1.0.0'], content, 'yarn-classic', dir),
      ['opt@1.0.0', 'inner@1.0.0']
    )
  })

  // Regression: spreading the blocks let dependencies override the range yarn.lock
  // records, so the production root missed its entry and --no-dev dropped the package.
  // yarn.lock holds only x@^1, which the dev-only tool also asks for.
  for (const [label, rootManifest] of [
    [
      'the optional range over the regular one',
      {
        optionalDependencies: { x: '^1' },
        dependencies: { x: '^2' },
        devDependencies: { tool: '^1' }
      }
    ],
    [
      'the regular range over a wildcard optional one',
      {
        optionalDependencies: { x: '*' },
        dependencies: { x: '^1' },
        devDependencies: { tool: '^1' }
      }
    ],
    [
      'the dev range for a wildcard regular one, as production',
      { dependencies: { x: '*' }, devDependencies: { x: '^1', tool: '^1' } }
    ]
  ] as const) {
    it(`asks for ${label}, as Yarn's normalized manifest does`, () => {
      const content = [
        entry('x@^1', '1.0.0'),
        entry('tool@^1', '1.0.0', '  dependencies:\n    x "^1"\n')
      ].join('\n')
      const dir = project({ 'package.json': rootManifest })
      assert.deepStrictEqual(kept(['x@1.0.0', 'tool@1.0.0'], content, 'yarn-classic', dir), [
        'x@1.0.0'
      ])
    })
  }

  it('keeps a wildcard or empty range when no block offers another', () => {
    const content = [
      entry('x@*', '1.0.0'),
      entry('"y@"', '1.0.0'),
      entry('tool@^1', '1.0.0', '  dependencies:\n    x "*"\n    y ""\n')
    ].join('\n')
    const dir = project({
      'package.json': { dependencies: { x: '*', y: '' }, devDependencies: { tool: '^1' } }
    })
    assert.deepStrictEqual(
      kept(['x@1.0.0', 'y@1.0.0', 'tool@1.0.0'], content, 'yarn-classic', dir),
      ['x@1.0.0', 'y@1.0.0']
    )
  })

  it('tells versions of one package apart by the range that asked for them', () => {
    const content = [
      entry('foo@^1', '1.0.0'),
      entry('foo@^2', '2.0.0'),
      entry('tool@^1', '1.0.0', '  dependencies:\n    foo "^2"\n')
    ].join('\n')
    const dir = project({
      'package.json': { dependencies: { foo: '^1' }, devDependencies: { tool: '^1' } }
    })
    assert.deepStrictEqual(kept(['foo@1.0.0', 'foo@2.0.0'], content, 'yarn-classic', dir), [
      'foo@1.0.0'
    ])
  })

  it('ignores a dependency line that belongs to no entry', () => {
    const content = `    orphan "^1"\n${entry('tool@^1', '1.0.0')}`
    const dir = project({ 'package.json': { devDependencies: { tool: '^1' } } })
    assert.deepStrictEqual(kept(['tool@1.0.0'], content, 'yarn-classic', dir), [])
  })

  it('reads quoted scoped names, ranges with spaces and unquoted ranges', () => {
    const content = [
      entry('tool@^1', '1.0.0', '  dependencies:\n    "@s/a" "^1 || ^2"\n    b latest\n'),
      entry('"@s/a@^1 || ^2"', '1.0.0'),
      entry('b@latest', '1.0.0')
    ].join('\n')
    const dir = project({ 'package.json': { devDependencies: { tool: '^1' } } })
    assert.deepStrictEqual(kept(['@s/a@1.0.0', 'b@1.0.0'], content, 'yarn-classic', dir), [])
  })

  it('finds every specifier of a merged header, aliases included', () => {
    const content = [entry('real@^1, "nick@npm:real@^1"', '1.0.0')].join('\n')
    const viaAlias = project({ 'package.json': { devDependencies: { nick: 'npm:real@^1' } } })
    assert.deepStrictEqual(kept(['real@1.0.0'], content, 'yarn-classic', viaAlias), [])
    const viaName = project({ 'package.json': { devDependencies: { real: '^1' } } })
    assert.deepStrictEqual(kept(['real@1.0.0'], content, 'yarn-classic', viaName), [])
  })

  it('credits an aliased entry to the real package', () => {
    const content = entry('"nick@npm:real@^1"', '1.0.0')
    const dir = project({ 'package.json': { devDependencies: { nick: 'npm:real@^1' } } })
    assert.deepStrictEqual(kept(['real@1.0.0', 'nick@1.0.0'], content, 'yarn-classic', dir), [
      'nick@1.0.0'
    ])
  })

  it('skips a malformed dependency line', () => {
    const content =
      entry('tool@^1', '1.0.0', '  dependencies:\n    "\n    b "^1"\n') + entry('b@^1', '1.0.0')
    const dir = project({ 'package.json': { devDependencies: { tool: '^1' } } })
    assert.deepStrictEqual(kept(['b@1.0.0'], content, 'yarn-classic', dir), [])
  })

  // Regression: a root package.json removed during the registry pass read as {},
  // so nothing looked dev-only and --no-dev passed every package off as production.
  it('refuses a project whose package.json is missing', () => {
    const dir = project()
    assert.throws(
      () => kept(['tool@1.0.0'], entry('tool@^1', '1.0.0'), 'yarn-classic', dir),
      (err: Error) => err.message === `--no-dev needs a readable package.json in ${dir}`
    )
  })

  it('refuses a project whose package.json cannot be parsed', () => {
    const dir = project({ 'package.json': '{ not json' })
    const prefix = `--no-dev needs a readable package.json in ${dir}: `
    assert.throws(
      () => kept(['tool@1.0.0'], entry('tool@^1', '1.0.0'), 'yarn-classic', dir),
      (err: Error) => err.message.startsWith(prefix) && err.message.length > prefix.length
    )
  })

  describe('workspaces', () => {
    const content = [
      entry('ms@^2', '2.1.3'),
      entry('debug@^4', '4.3.7'),
      entry('bare@^1', '1.0.0')
    ].join('\n')
    const member = { dependencies: { ms: '^2' }, devDependencies: { debug: '^4' } }

    // Regression: yarn.lock has no workspace entries, so their dependencies had no root.
    for (const [label, workspaces] of [
      ['an array', ['packages/*']],
      ['an object', { packages: ['packages/*'] }]
    ] as const) {
      it(`reads member manifests from ${label} of workspace globs`, () => {
        const dir = project({
          'package.json': { devDependencies: { ms: '^2', debug: '^4' }, workspaces },
          'packages/a/package.json': member
        })
        assert.deepStrictEqual(kept(['ms@2.1.3', 'debug@4.3.7'], content, 'yarn-classic', dir), [
          'ms@2.1.3'
        ])
      })
    }

    it('does not take a manifest under node_modules for a member', () => {
      const dir = project({
        'package.json': { devDependencies: { ms: '^2' }, workspaces: ['packages/**'] },
        'packages/node_modules/x/package.json': { dependencies: { ms: '^2' } }
      })
      assert.deepStrictEqual(kept(['ms@2.1.3'], content, 'yarn-classic', dir), [])
    })

    /**
     * Filters a project whose one member has the given manifest, and expects a throw.
     * @param {string} memberJson The member's package.json content.
     * @param {RegExp} reason What the message carries after the member's directory.
     * @returns {void}
     */
    function assertMemberRefused(memberJson: string, reason: RegExp): void {
      const dir = project({
        'package.json': { devDependencies: { bare: '^1' }, workspaces: ['packages/*'] },
        'packages/a/package.json': memberJson
      })
      const prefix = `--no-dev needs a readable package.json in ${join(dir, 'packages', 'a')}`
      assert.throws(
        () => kept(['bare@1.0.0'], content, 'yarn-classic', dir),
        (err: Error) =>
          err.message.startsWith(prefix) && reason.test(err.message.slice(prefix.length))
      )
    }

    // Regression: the member was skipped, so what only it needs looked dev-only.
    it('refuses a member whose manifest cannot be parsed, as the CLI does the root', () => {
      assertMemberRefused('{ not json', /^: ./u)
    })

    it('refuses a member whose manifest is null, naming why', () => {
      assertMemberRefused('null', /^: not a JSON object$/u)
    })

    it('reads an object with no packages as no members', () => {
      const dir = project({
        'package.json': { devDependencies: { bare: '^1' }, workspaces: {} },
        'packages/a/package.json': { dependencies: { bare: '^1' } }
      })
      assert.deepStrictEqual(kept(['bare@1.0.0'], content, 'yarn-classic', dir), [])
    })

    it('reads the patterns under packages in an object', () => {
      const dir = project({
        'package.json': {
          devDependencies: { bare: '^1' },
          workspaces: { packages: ['packages/*'] }
        },
        'packages/a/package.json': { dependencies: { bare: '^1' } }
      })
      assert.deepStrictEqual(kept(['bare@1.0.0'], content, 'yarn-classic', dir), ['bare@1.0.0'])
    })

    // Regression: package.json was cast to its type unchecked, so a string where the
    // pattern list belongs crashed with a TypeError, or read as no workspaces.
    for (const [label, workspaces] of [
      ['a string under packages', { packages: 'packages/*' }],
      ['a string', 'packages/*'],
      ['a list holding a non-string', ['packages/*', 5]]
    ] as const) {
      it(`refuses ${label} as the workspaces field`, () => {
        const dir = project({ 'package.json': { workspaces } })
        assert.throws(
          () => kept(['bare@1.0.0'], content, 'yarn-classic', dir),
          (err: unknown) =>
            !(err instanceof TypeError) &&
            String(err).includes(
              `--no-dev cannot read the workspaces field of ${join(dir, 'package.json')}`
            )
        )
      })
    }
  })

  describe('peers', () => {
    const content = [
      entry('host@^1', '1.0.0'),
      entry('react@^18', '18.3.1', '  dependencies:\n    loose "^1"\n'),
      entry('react-dom@^18', '18.3.1'),
      entry('loose@^1', '1.4.0')
    ].join('\n')
    const dir = (): string =>
      project({
        'package.json': {
          dependencies: { host: '^1' },
          devDependencies: { react: '^18', 'react-dom': '^18' }
        }
      })

    // yarn install --production does this: it adds a resolved peer as a real dependency.
    it('keeps a dev root that a production package peers on, and what it needs', () => {
      const packages: Package[] = [
        { name: 'host', version: '1.0.0', peerDependencies: { react: '^18' } },
        { name: 'react', version: '18.3.1' },
        { name: 'react-dom', version: '18.3.1' },
        { name: 'loose', version: '1.4.0' }
      ]
      assert.deepStrictEqual(
        filterDevPackages(packages, dir(), content, 'yarn-classic').map(p => p.name),
        ['host', 'react', 'loose']
      )
    })

    it('does not apply when no production package names the peer', () => {
      const all = ['host@1.0.0', 'react@18.3.1', 'react-dom@18.3.1', 'loose@1.4.0']
      assert.deepStrictEqual(kept(all, content, 'yarn-classic', dir()), ['host@1.0.0'])
    })

    /**
     * Filters the fixture with host peering on the given packages.
     * @param {Record<string, unknown>} peerDependencies Host's peers; values are unchecked.
     * @returns {string[]} The names of the surviving packages.
     */
    function keptWithPeers(peerDependencies: Record<string, unknown>): string[] {
      const packages = [
        { name: 'host', version: '1.0.0', peerDependencies },
        { name: 'react', version: '18.3.1' },
        { name: 'react-dom', version: '18.3.1' },
        { name: 'loose', version: '1.4.0' }
      ] as Package[]
      return filterDevPackages(packages, dir(), content, 'yarn-classic').map(p => p.name)
    }

    // Regression: a dev root was promoted on its name alone, so a copy Yarn does not
    // link as the peer, because its version misses the range, counted as production.
    it('ignores a dev root whose version does not satisfy the peer range', () => {
      assert.deepStrictEqual(keptWithPeers({ react: '^17' }), ['host'])
    })

    it('links a dev root for a wildcard peer range', () => {
      assert.deepStrictEqual(keptWithPeers({ react: '*' }), ['host', 'react', 'loose'])
    })

    it('ignores a peer range that is not a string', () => {
      assert.deepStrictEqual(keptWithPeers({ react: 18 }), ['host'])
    })

    it('ignores a dev root that yarn.lock does not resolve', () => {
      const missing = project({
        'package.json': { dependencies: { host: '^1' }, devDependencies: { ghost: '^1' } }
      })
      const packages: Package[] = [
        { name: 'host', version: '1.0.0', peerDependencies: { ghost: '^1' } }
      ]
      assert.deepStrictEqual(
        filterDevPackages(packages, missing, content, 'yarn-classic').map(p => p.name),
        ['host']
      )
    })
  })
})
