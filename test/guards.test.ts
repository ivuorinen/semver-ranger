import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { constraintFields, readConstraints, type RawConstraints } from '../src/guards.ts'

/**
 * Reads constraint fields that the test expects to be readable.
 * @param {RawConstraints} data The fields as a manifest declares them.
 * @returns {Object} The fields as maps.
 */
function fieldsOf(data: RawConstraints): object {
  const read = readConstraints(data)
  assert.ok(read.kind === 'read', `unexpectedly unusable: ${JSON.stringify(data)}`)
  return read.fields
}

/**
 * Reads constraint fields that the test expects to be unusable.
 * @param {RawConstraints} data The fields as a manifest declares them.
 * @returns {string} Why they cannot be read.
 */
function errorOf(data: RawConstraints): string {
  const read = readConstraints(data)
  assert.ok(read.kind === 'unusable', `unexpectedly readable: ${JSON.stringify(data)}`)
  return read.error
}

describe('readConstraints', () => {
  it('keeps maps as they are, and leaves out absent and null fields', () => {
    const engines = { node: '>=18', npm: 7 }
    assert.deepStrictEqual(fieldsOf({ engines, peerDependencies: null }), { engines })
    assert.deepStrictEqual(fieldsOf({}), {})
  })

  // Regression: an `engines` string or array was dropped, so a package that
  // declared a node range in the form old manifests use was left out of the node
  // range with nothing to say so.
  it('reads an engines string that is a range as the node range', () => {
    assert.deepStrictEqual(fieldsOf({ engines: '>= 0.4' }), { engines: { node: '>= 0.4' } })
  })

  it('reads any other engines string as one entry naming its engine', () => {
    assert.deepStrictEqual(fieldsOf({ engines: 'node >=0.6 <0.9' }), {
      engines: { node: '>=0.6 <0.9' }
    })
  })

  it('reads an engines array as engine names, each with an optional range', () => {
    assert.deepStrictEqual(fieldsOf({ engines: ['v8', ' node>=0.8 ', '', 'npm 1.x'] }), {
      engines: { v8: '*', node: '>=0.8', npm: '1.x' }
    })
  })

  // Regression: a `peerDependencies` string or array was dropped the same way.
  it('splits a peerDependencies string on whitespace and commas, as npm did', () => {
    assert.deepStrictEqual(fieldsOf({ peerDependencies: 'react@^16 @scope/x@1.x, vue' }), {
      peerDependencies: { react: '^16', '@scope/x': '1.x', vue: '*' }
    })
  })

  it('reads a peerDependencies array of names with optional ranges', () => {
    assert.deepStrictEqual(fieldsOf({ peerDependencies: ['react >=16', '@types/node'] }), {
      peerDependencies: { react: '>=16', '@types/node': '*' }
    })
  })

  // Regression: an entry named `__proto__` was assigned to a plain object, which
  // sets its prototype instead of adding a key, so the range was dropped and the
  // name could be listed twice.
  it('keeps an entry named __proto__ as a key of its own', () => {
    assert.deepStrictEqual(fieldsOf({ peerDependencies: ['__proto__@^1'] }), {
      peerDependencies: Object.fromEntries([['__proto__', '^1']])
    })
    assert.strictEqual(
      errorOf({ peerDependencies: '__proto__@1 __proto__@2' }),
      '"peerDependencies" names "__proto__" twice'
    )
  })

  it('refuses a field that is not a map, a string or an array', () => {
    assert.strictEqual(errorOf({ engines: 7 }), '"engines" is not an object, a string or an array')
  })

  it('refuses a list entry that is not a string', () => {
    assert.strictEqual(
      errorOf({ peerDependencies: ['react', { vue: '3' }] }),
      '"peerDependencies" has an entry that is not a string'
    )
  })

  // A bare range in a list could belong to any engine or package; only a whole
  // engines string is taken for the node range, as npm took it.
  it('refuses a list entry that names nothing', () => {
    assert.strictEqual(errorOf({ engines: ['>=0.4'] }), '"engines" entry ">=0.4" names nothing')
  })

  it('refuses a name listed twice', () => {
    assert.strictEqual(
      errorOf({ engines: { node: '>=18' }, peerDependencies: 'a@1 a@2' }),
      '"peerDependencies" names "a" twice'
    )
  })
})

describe('constraintFields', () => {
  it('returns the fields as maps', () => {
    assert.deepStrictEqual(constraintFields({ engines: 'node 4' }, 'entry'), {
      engines: { node: '4' }
    })
  })

  it('names the entry when a field cannot be read', () => {
    assert.throws(() => constraintFields({ engines: true }, 'lockfile: entry "a"'), {
      message: 'lockfile: entry "a": "engines" is not an object, a string or an array'
    })
  })
})
