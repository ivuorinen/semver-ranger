/**
 * A manifest's `engines` or `peerDependencies` object. Values stay `unknown`:
 * manifests are not validated, so a value can be a number, null or an object,
 * and the analysis reports such a value as an unparseable range. Typing them as
 * strings let a scalar field pass for a map and be indexed by target name.
 */
export type ConstraintMap = Readonly<Record<string, unknown>>

export interface Package {
  /** Registry name; for an aliased dependency this is the real package, not the alias */
  name: string
  version: string
  /** Directory under node_modules, when that differs from the registry name */
  alias?: string
  /**
   * A workspace member or a git, file or tarball source. A registry lookup could
   * only fail or find an unrelated package, and would disclose the name.
   * Only ever `true`: with `false` allowed, absent and `false` both meant "no",
   * and every reader had to test `!== true` to treat them alike.
   */
  unpublished?: true
  /**
   * Constraints are known, so an absent field means none were declared. Only
   * ever `true`, like `unpublished`.
   */
  hasMetadata?: true
  engines?: ConstraintMap
  peerDependencies?: ConstraintMap
  /**
   * The latest release, all from one registry answer. Separate optional fields
   * implied a latest constraint could exist without a version, and the fallback
   * written for that case was a branch no test could reach.
   */
  latest?: {
    version: string
    engines?: ConstraintMap
    peerDependencies?: ConstraintMap
  }
}

export interface RangeEntry {
  package: string
  version: string
  range: string
}

/**
 * What a set of ranges allows. One member per outcome: a nullable intersection
 * beside a conflict list also allowed a range and conflicts at once, and told
 * "no valid range declared" from "conflict" only by the list's length.
 */
export type Verdict =
  | { kind: 'range'; range: string }
  /** The entries that break the intersection; never empty */
  | { kind: 'conflict'; conflicts: RangeEntry[] }
  /** No declared range is valid semver, or none was declared */
  | { kind: 'none' }

/** One side of a target's analysis: the installed versions or the latest releases */
export interface RangeAnalysis {
  /** Every declared range, invalid ones included */
  ranges: RangeEntry[]
  verdict: Verdict
  /** The ranges that are not valid semver, reported beside any verdict */
  invalid: RangeEntry[]
}

/**
 * A target analysed at the installed versions and at the latest releases. Each
 * side used to be four flat fields, the latest ones prefixed `latest`.
 */
export interface AnalysisTarget {
  name: string
  source: 'engines' | 'peerDependencies'
  installed: RangeAnalysis
  latest: RangeAnalysis
}

export interface NameVersion {
  name: string
  version: string
}

export interface PackageVersion {
  version: string
}

/**
 * A package.json whose dependency blocks are known to be objects. Their ranges
 * and the workspaces field are not checked, so they stay `unknown`: each reader
 * checks what it uses.
 */
export interface PackageDeps {
  dependencies?: ConstraintMap
  devDependencies?: ConstraintMap
  optionalDependencies?: ConstraintMap
  /** Workspace globs, either directly or under `packages` */
  workspaces?: unknown
}

export type LockfileType = 'npm' | 'yarn-classic' | 'yarn-berry' | 'pnpm'
export type ManagerType = 'npm' | 'yarn' | 'pnpm'

/** A lockfile found on disk; its manager follows from `type` (see FORMATS) */
export interface DetectedLockfile {
  path: string
  type: LockfileType
}
