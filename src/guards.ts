/**
 * Checks shared by every module that reads untrusted JSON or YAML: lockfiles,
 * package.json files, registry responses and the cache files.
 *
 * They live outside src/cache/ so the parsers can use them without depending on
 * the module that owns the cache stores, and so each check is written once:
 * four hand-written copies had drifted, and one of them let `null` through.
 */
import semver from 'semver'
import type { ConstraintMap, Package } from './types.ts'

/** A manifest's or lockfile entry's constraint fields, as read: anything at all */
export interface RawConstraints {
  engines?: unknown
  peerDependencies?: unknown
}

/** The manifest fields the analysis reads constraints from */
type ConstraintField = 'engines' | 'peerDependencies'

/**
 * The name that starts an entry of a constraint list. It stops where a range can
 * start, at an `@` or a space; a scoped name keeps its leading `@`.
 */
const LIST_NAME = /^(?:@[^\s/@]+\/)?[^\s@<>=~^|]+/u

/** One constraint field as read: absent, a map of constraints, or why it is neither */
type FieldRead =
  { kind: 'absent' } | { kind: 'read'; map: ConstraintMap } | { kind: 'unusable'; error: string }

/** A manifest's or lockfile entry's constraint fields, or why one cannot be read */
export type ConstraintRead =
  | { kind: 'read'; fields: Pick<Package, 'engines' | 'peerDependencies'> }
  | { kind: 'unusable'; error: string }

/**
 * Narrows a parsed JSON or YAML value to an object with string keys.
 * @param {unknown} value The value to check.
 * @returns {boolean} True for a non-null, non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Returns a value that the format requires to be an object.
 *
 * The parsers cast blocks and entries to their types unchecked, so a `null`
 * entry crashed with a TypeError that the CLI prints as a programming error, and
 * a string block was iterated as entries named "0", "1", and so on.
 * @param {unknown} value The value to check.
 * @param {string} message The error message naming what is wrong and where.
 * @returns {Record<string, unknown>} The value.
 * @throws {Error} With the message, if the value is not a non-null, non-array object.
 */
export function expectRecord(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(message)
  return value
}

/**
 * Returns a value that the format requires to be a string.
 * @param {unknown} value The value to check.
 * @param {string} message The error message naming what is wrong and where.
 * @returns {string} The value.
 * @throws {Error} With the message, if the value is not a string.
 */
export function expectString(value: unknown, message: string): string {
  if (typeof value !== 'string') throw new Error(message)
  return value
}

/**
 * Returns a value that the format allows to be absent, and otherwise requires to
 * be a string. A number in an identity field such as `version` reached the
 * output table and crashed it with a TypeError.
 * @param {unknown} value The value to check.
 * @param {string} message The error message naming what is wrong and where.
 * @returns {string | undefined} The value.
 * @throws {Error} With the message, if the value is present and not a string.
 */
export function optionalString(value: unknown, message: string): string | undefined {
  return typeof value === 'undefined' ? value : expectString(value, message)
}

/**
 * Turns a constraint list into a map, as npm 1.x did: `node >=0.8` and
 * `react@^16` name their range, and a bare name allows any version. CommonJS
 * lists such as `["v8", "node"]` name engines, so a list entry is never taken
 * for a node range.
 *
 * The entries are collected in a Map and become own properties through
 * Object.fromEntries. Assigned to a plain object, an entry named `__proto__`
 * set its prototype instead of adding a key: the range was dropped and the name
 * could be listed twice.
 * @param {ConstraintField} field The field the list came from.
 * @param {unknown[]} entries The list.
 * @returns {FieldRead} The map, or why an entry has no place in one.
 */
function listToMap(field: ConstraintField, entries: unknown[]): FieldRead {
  const ranges = new Map<string, string>()
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      return { kind: 'unusable', error: `"${field}" has an entry that is not a string` }
    }
    const text = entry.trim()
    if (text === '') continue
    const name = LIST_NAME.exec(text)?.[0]
    if (typeof name === 'undefined') {
      return { kind: 'unusable', error: `"${field}" entry ${JSON.stringify(text)} names nothing` }
    }
    if (ranges.has(name)) {
      return { kind: 'unusable', error: `"${field}" names ${JSON.stringify(name)} twice` }
    }
    // What follows the name, less the `@` of `react@^16`
    const range = text.slice(name.length).trim().replace(/^@/u, '').trim()
    ranges.set(name, range === '' ? '*' : range)
  }
  return { kind: 'read', map: Object.fromEntries(ranges) }
}

/**
 * Reads one constraint field into the map the analysis indexes by target name.
 *
 * Old manifests declare a field as a string or an array, and npm 1.x read both:
 * an `engines` string that is a valid range is the node range, and any other
 * string is a one-entry list. npm split a dependency string on whitespace and
 * commas, and a `peerDependencies` string is split the same way. Dropped, these
 * declarations left the package out of a range it constrains, with nothing to
 * say so. `null` declares nothing, as it did for npm.
 * @param {ConstraintField} field The field's name.
 * @param {unknown} value The field's value, as read.
 * @returns {FieldRead} The field as a map, absent, or why it is neither.
 */
function readField(field: ConstraintField, value: unknown): FieldRead {
  if (typeof value === 'undefined' || value === null) return { kind: 'absent' }
  if (isRecord(value)) return { kind: 'read', map: value }
  if (Array.isArray(value)) return listToMap(field, value)
  if (typeof value !== 'string') {
    return { kind: 'unusable', error: `"${field}" is not an object, a string or an array` }
  }
  if (field === 'peerDependencies') return listToMap(field, value.split(/[\s,]+/u))
  return semver.validRange(value) === null
    ? listToMap(field, [value])
    : { kind: 'read', map: { node: value } }
}

/**
 * Reads the constraint fields, converting the string and array forms that old
 * manifests use (see readField).
 *
 * Each field is read whole or not at all. A list entry that is not a string or
 * names nothing, or a name listed twice, cannot be placed under any target, so
 * the caller reports it instead of analysing what is left.
 * @param {RawConstraints} data The fields as read.
 * @returns {ConstraintRead} The fields as maps, or why one cannot be read.
 */
export function readConstraints(data: RawConstraints): ConstraintRead {
  const engines = readField('engines', data.engines)
  if (engines.kind === 'unusable') return engines
  const peerDependencies = readField('peerDependencies', data.peerDependencies)
  if (peerDependencies.kind === 'unusable') return peerDependencies
  return {
    kind: 'read',
    fields: {
      ...(engines.kind === 'read' && { engines: engines.map }),
      ...(peerDependencies.kind === 'read' && { peerDependencies: peerDependencies.map })
    }
  }
}

/**
 * Returns a lockfile entry's constraint fields as maps (see readConstraints).
 * @param {RawConstraints} data The fields as read.
 * @param {string} where The entry, for the error message.
 * @returns {Pick<Package, 'engines' | 'peerDependencies'>} The fields as maps.
 * @throws {Error} Naming the entry, if a field cannot be read.
 */
export function constraintFields(
  data: RawConstraints,
  where: string
): Pick<Package, 'engines' | 'peerDependencies'> {
  const read = readConstraints(data)
  if (read.kind === 'unusable') throw new Error(`${where}: ${read.error}`)
  return read.fields
}
