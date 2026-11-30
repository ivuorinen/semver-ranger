import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { GLOBALCONFIG_ENV, PREFIX_ENV, USERCONFIG_ENV } from './helpers.ts'

describe('registryFor', () => {
  const REGISTRY_ENV = 'npm_config_registry'

  it('defaults to the public npm registry', async () => {
    const { registryFor } = await import('../../src/registry/client.ts')
    delete process.env[REGISTRY_ENV]
    assert.strictEqual(registryFor('express', new Map()), 'https://registry.npmjs.org')
  })

  it('honours npm_config_registry and strips trailing slashes', async () => {
    const { registryFor } = await import('../../src/registry/client.ts')
    process.env[REGISTRY_ENV] = 'https://npm.internal.example.com//'
    try {
      assert.strictEqual(registryFor('express', new Map()), 'https://npm.internal.example.com')
    } finally {
      delete process.env[REGISTRY_ENV]
    }
  })

  it('treats an empty npm_config_registry as unset', async () => {
    const { registryFor } = await import('../../src/registry/client.ts')
    process.env[REGISTRY_ENV] = ''
    const registries = new Map([['registry', 'https://mirror.example.com']])
    try {
      assert.strictEqual(registryFor('express', registries), 'https://mirror.example.com')
    } finally {
      delete process.env[REGISTRY_ENV]
    }
  })

  // npm matches these variables in any case; only lower case used to be read.
  for (const variable of ['NPM_CONFIG_REGISTRY', 'Npm_Config_Registry']) {
    it(`honours ${variable}`, async () => {
      const { registryFor } = await import('../../src/registry/client.ts')
      process.env[variable] = 'https://upper.example.com'
      try {
        assert.strictEqual(registryFor('express', new Map()), 'https://upper.example.com')
      } finally {
        delete process.env[variable]
      }
    })
  }

  it('is not masked by an empty variable in another case', async () => {
    const { registryFor } = await import('../../src/registry/client.ts')
    process.env.NPM_CONFIG_REGISTRY = 'https://upper.example.com'
    process.env[REGISTRY_ENV] = ''
    try {
      assert.strictEqual(registryFor('express', new Map()), 'https://upper.example.com')
    } finally {
      delete process.env.NPM_CONFIG_REGISTRY
      delete process.env[REGISTRY_ENV]
    }
  })

  // Two spellings of one variable can both be set on POSIX; npm keeps the last.
  it('lets the last of two spellings win', async () => {
    const { registryFor } = await import('../../src/registry/client.ts')
    process.env.NPM_CONFIG_REGISTRY = 'https://first.example.com'
    process.env[REGISTRY_ENV] = 'https://last.example.com'
    try {
      assert.strictEqual(registryFor('express', new Map()), 'https://last.example.com')
    } finally {
      delete process.env.NPM_CONFIG_REGISTRY
      delete process.env[REGISTRY_ENV]
    }
  })

  it('prefers a scope-specific registry for scoped packages', async () => {
    const { registryFor } = await import('../../src/registry/client.ts')
    process.env[REGISTRY_ENV] = 'https://npm.internal.example.com'
    const registries = new Map([['@acme:registry', 'https://acme.example.com']])
    try {
      assert.strictEqual(registryFor('@acme/thing', registries), 'https://acme.example.com')
      assert.strictEqual(registryFor('express', registries), 'https://npm.internal.example.com')
    } finally {
      delete process.env[REGISTRY_ENV]
    }
  })
})

describe('.npmrc registries', () => {
  const root = mkdtempSync(join(tmpdir(), 'semver-ranger-npmrc-'))

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('reads scope and default settings, with the project over the user', async () => {
    const { readRegistries } = await import('../../src/registry/client.ts')
    const user = join(root, 'user-npmrc')
    writeFileSync(user, 'registry=https://user.example.com/\n@a:registry=https://a.example.com/\n')
    writeFileSync(
      join(root, '.npmrc'),
      [
        'registry = "https://project.example.com/"',
        ';registry=https://off.example.com/',
        '#registry=https://off.example.com/'
      ].join('\n')
    )
    process.env[USERCONFIG_ENV] = user
    try {
      const found = readRegistries(root)
      assert.strictEqual(found.get('registry'), 'https://project.example.com/')
      assert.strictEqual(found.get('@a:registry'), 'https://a.example.com/')
    } finally {
      process.env[USERCONFIG_ENV] = '/nonexistent/.npmrc'
    }
  })

  it('honours NPM_CONFIG_USERCONFIG', async () => {
    const { readRegistries } = await import('../../src/registry/client.ts')
    const user = join(root, 'upper-npmrc')
    writeFileSync(user, 'registry=https://upper-user.example.com/\n')
    delete process.env[USERCONFIG_ENV]
    process.env.NPM_CONFIG_USERCONFIG = user
    try {
      const found = readRegistries(join(root, 'no-project-npmrc'))
      assert.strictEqual(found.get('registry'), 'https://upper-user.example.com/')
    } finally {
      delete process.env.NPM_CONFIG_USERCONFIG
      process.env[USERCONFIG_ENV] = '/nonexistent/.npmrc'
    }
  })

  /**
   * Reads the default registry with a ~/.npmrc in a home directory of its own,
   * and restores the process afterwards.
   * @param {string} name The home directory, under the test root.
   * @param {Function} arrange Leaves npm naming no other user configuration.
   * @returns {Promise<string | undefined>} The default registry read from the file.
   */
  async function viaHome(name: string, arrange: () => void): Promise<string | undefined> {
    const { readRegistries } = await import('../../src/registry/client.ts')
    const home = join(root, name)
    mkdirSync(home)
    writeFileSync(join(home, '.npmrc'), 'registry=https://home.example.com/\n')
    const originalHome = process.env.HOME
    arrange()
    process.env.HOME = home
    try {
      return readRegistries(join(root, 'no-project-npmrc')).get('registry')
    } finally {
      process.env.HOME = originalHome
      process.env[USERCONFIG_ENV] = '/nonexistent/.npmrc'
    }
  }

  it('falls back to ~/.npmrc when the user configuration variable is empty', async () => {
    const found = await viaHome('empty-userconfig-home', () => (process.env[USERCONFIG_ENV] = ''))
    assert.strictEqual(found, 'https://home.example.com/')
  })

  it('reads ~/.npmrc when npm names no other user configuration', async () => {
    const found = await viaHome('home', () => delete process.env[USERCONFIG_ENV])
    assert.strictEqual(found, 'https://home.example.com/')
  })

  // Regression: only the user and project files were read, so a scope configured
  // with `npm config set --global` was looked up on the default registry.
  it('reads the global npmrc beneath the user and project files', async () => {
    const { readRegistries } = await import('../../src/registry/client.ts')
    const global = join(root, 'global-npmrc')
    writeFileSync(
      global,
      '@g:registry=https://global.example.com/\nregistry=https://global-default.example.com/\n'
    )
    const user = join(root, 'over-global-npmrc')
    writeFileSync(user, 'registry=https://user.example.com/\n')
    process.env[GLOBALCONFIG_ENV] = global
    process.env[USERCONFIG_ENV] = user
    try {
      const found = readRegistries(join(root, 'no-project-npmrc'))
      assert.strictEqual(found.get('@g:registry'), 'https://global.example.com/')
      assert.strictEqual(found.get('registry'), 'https://user.example.com/')
    } finally {
      process.env[GLOBALCONFIG_ENV] = '/nonexistent/npmrc'
      process.env[USERCONFIG_ENV] = '/nonexistent/.npmrc'
    }
  })

  /**
   * Reads the registries with npm's global npmrc located from the prefix, as when
   * npm names no globalconfig, and restores the process afterwards.
   * @param {string} prefix Where the global npmrc is written, under `etc`.
   * @param {Function} arrange Points the process at that prefix.
   * @returns {Promise<string | undefined>} The scope registry read from the file.
   */
  async function viaPrefix(prefix: string, arrange: () => void): Promise<string | undefined> {
    const { readRegistries } = await import('../../src/registry/client.ts')
    mkdirSync(join(prefix, 'etc'), { recursive: true })
    writeFileSync(join(prefix, 'etc', 'npmrc'), '@p:registry=https://prefix.example.com/\n')
    const { execPath, platform } = process
    const PREFIX = process.env.PREFIX
    delete process.env[GLOBALCONFIG_ENV]
    delete process.env.PREFIX
    try {
      arrange()
      return readRegistries(join(root, 'no-project-npmrc')).get('@p:registry')
    } finally {
      process.execPath = execPath
      Object.defineProperty(process, 'platform', { value: platform })
      if (typeof PREFIX === 'undefined') delete process.env.PREFIX
      else process.env.PREFIX = PREFIX
      delete process.env[PREFIX_ENV]
      process.env[GLOBALCONFIG_ENV] = '/nonexistent/npmrc'
    }
  }

  const locations: [string, (prefix: string) => void][] = [
    [PREFIX_ENV, prefix => (process.env[PREFIX_ENV] = prefix)],
    ['PREFIX', prefix => (process.env.PREFIX = prefix)],
    [
      'the directory above the Node binary',
      prefix => (process.execPath = join(prefix, 'bin', 'node'))
    ],
    [
      "the Node binary's directory on Windows",
      prefix => {
        Object.defineProperty(process, 'platform', { value: 'win32' })
        process.execPath = join(prefix, 'node.exe')
      }
    ]
  ]
  for (const [index, [label, arrange]] of locations.entries()) {
    it(`finds the global npmrc under ${label}`, async () => {
      const prefix = join(root, `prefix-${index}`)
      assert.strictEqual(
        await viaPrefix(prefix, () => arrange(prefix)),
        'https://prefix.example.com/'
      )
    })
  }

  // Regression: `${VAR}` was used as written, so a registry configured through the
  // environment failed every lookup for its scope.
  it('expands environment references as npm does', async () => {
    const { readRegistries } = await import('../../src/registry/client.ts')
    const dir = join(root, 'env-references')
    mkdirSync(dir)
    writeFileSync(
      join(dir, '.npmrc'),
      [
        '@set:registry=${SR_TEST_HOST}/npm/',
        '@unset:registry=https://${SR_TEST_UNSET}/',
        '@optional:registry=https://r${SR_TEST_UNSET?}.example.com/',
        '@escaped:registry=\\${SR_TEST_HOST}',
        '@doubled:registry=\\\\${SR_TEST_HOST}',
        '@${SR_TEST_SCOPE}:registry=https://scoped.example.com/'
      ].join('\n')
    )
    process.env.SR_TEST_HOST = 'https://env.example.com'
    process.env.SR_TEST_SCOPE = 'from-env'
    try {
      const found = readRegistries(dir)
      assert.deepStrictEqual(Object.fromEntries(found), {
        '@set:registry': 'https://env.example.com/npm/',
        '@unset:registry': 'https://${SR_TEST_UNSET}/',
        '@optional:registry': 'https://r.example.com/',
        '@escaped:registry': '${SR_TEST_HOST}',
        '@doubled:registry': '\\https://env.example.com',
        '@from-env:registry': 'https://scoped.example.com/'
      })
    } finally {
      delete process.env.SR_TEST_HOST
      delete process.env.SR_TEST_SCOPE
    }
  })

  it('uses the default registry from .npmrc when the environment has none', async () => {
    const { registryFor } = await import('../../src/registry/client.ts')
    const registries = new Map([['registry', 'https://mirror.example.com/']])
    assert.strictEqual(registryFor('express', registries), 'https://mirror.example.com')
  })

  // Regression: an unreadable file was skipped like a missing one, so the private
  // scope it named was looked up on the default registry.
  it(
    'fails before any request on a .npmrc it cannot read',
    // Root reads a mode 000 file anyway, and Windows has no getuid or mode bits.
    { skip: (process.getuid?.() ?? 0) === 0 && 'needs a non-root POSIX user' },
    async () => {
      const { resolveRegistry } = await import('../../src/registry/client.ts')
      const dir = join(root, 'unreadable')
      mkdirSync(dir)
      const npmrc = join(dir, '.npmrc')
      writeFileSync(npmrc, '@corp:registry=https://private.example.com/\n')
      chmodSync(npmrc, 0o000)
      let calls = 0
      const original = globalThis.fetch
      globalThis.fetch = (async () => {
        calls += 1
        return { ok: false, status: 404 }
      }) as unknown as typeof fetch
      try {
        await assert.rejects(
          resolveRegistry([{ name: '@corp/secret-tool', version: '1.0.0' }], {
            offline: false,
            projectDir: dir
          }),
          { message: `cannot read ${npmrc}: EACCES: permission denied, open '${npmrc}'` }
        )
        assert.strictEqual(calls, 0)
      } finally {
        globalThis.fetch = original
      }
    }
  )

  it('does not serve one registry the cached answer of another', async () => {
    const { resolveRegistry } = await import('../../src/registry/client.ts')
    const { setVersionData, flushCache } = await import('../../src/cache/index.ts')
    const name = `@prefixed/pkg-${Date.now()}`
    setVersionData(`${name}@1.0.0`, { engines: { node: '>=1' } })
    flushCache()
    const dir = join(root, 'scoped')
    mkdirSync(dir)
    writeFileSync(join(dir, '.npmrc'), '@prefixed:registry=https://private.example.com/\n')

    const urls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input))
      return { ok: true, json: async () => ({ version: '1.0.0', engines: { node: '>=2' } }) }
    }) as unknown as typeof fetch
    try {
      const { packages } = await resolveRegistry([{ name, version: '1.0.0' }], {
        offline: false,
        projectDir: dir
      })
      assert.strictEqual(packages[0].engines?.node, '>=2')
      assert.ok(urls.every(url => url.startsWith('https://private.example.com/')))
    } finally {
      globalThis.fetch = original
    }
  })
})
