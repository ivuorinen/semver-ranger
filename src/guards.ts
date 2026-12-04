/**
 * Checks shared by every module that reads untrusted JSON or YAML: lockfiles,
 * package.json files, registry responses and the cache files.
 *
 * They live outside src/cache/ so the parsers can use them without depending on
 * the module that owns the cache stores, and so each check is written once:
 * four hand-written copies had drifted, and one of them let `null` through.
 */
import type { Package } from './types.ts'

/** A manifest's or lockfile entry's constraint fields, as read: anything at all */
export interface RawConstraints {
  engines?: unknown
  peerDependencies?: unknown
}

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
 * Keeps the constraint fields that are objects, the only shape the analysis can
 * index by target name.
 *
 * Old manifests and lockfile entries declare `engines` as a string or an array.
 * No real target name finds anything in one, so dropping it loses nothing the
 * analysis used. Kept, it was indexed anyway: `"x"` under the --check target
 * `length` yielded 1, reported as the unparseable range "not a string: 1", and
 * a stored copy failed the cache's read check on every later run.
 * @param {RawConstraints} data The fields as read.
 * @returns {Pick<Package, 'engines' | 'peerDependencies'>} The fields that are objects.
 */
export function constraintFields(
  data: RawConstraints
): Pick<Package, 'engines' | 'peerDependencies'> {
  return {
    ...(isRecord(data.engines) && { engines: data.engines }),
    ...(isRecord(data.peerDependencies) && { peerDependencies: data.peerDependencies })
  }
}
