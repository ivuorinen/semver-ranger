import type { LockfileType, ManagerType, Package } from '../types.ts'
import { parseNpmLockfile } from './npm.ts'
import { parsePnpmLockfile } from './pnpm.ts'
import { parseYarnBerryLockfile } from './yarn-berry.ts'
import { parseYarnClassicLockfile } from './yarn-classic.ts'

/** What the CLI needs to know about one lockfile format */
interface Format {
  /** The package manager that writes it; its engines entry is analysed beside node */
  manager: ManagerType
  parse: (content: string) => Package[]
}

/**
 * Every lockfile format, by type.
 *
 * A record over the type union makes a missing format a compile error. The
 * if/else chain it replaces parsed any type it did not list as pnpm, and a
 * `manager` stored beside `type` let `{ type: 'pnpm', manager: 'npm' }` type-check.
 * It lives here rather than in detect.ts because both Yarn parsers import
 * detect.ts, which importing them would turn into a cycle.
 */
export const FORMATS: Readonly<Record<LockfileType, Format>> = {
  npm: { manager: 'npm', parse: parseNpmLockfile },
  'yarn-classic': { manager: 'yarn', parse: parseYarnClassicLockfile },
  'yarn-berry': { manager: 'yarn', parse: parseYarnBerryLockfile },
  pnpm: { manager: 'pnpm', parse: parsePnpmLockfile }
}
