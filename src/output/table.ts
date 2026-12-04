import type { AnalysisTarget, Package, RangeAnalysis, RangeEntry } from '../types.ts'

// A pseudo-terminal allocated without a size reports 0 columns, not undefined.
const WIDTH = process.stdout.columns || 80
const SEP = '─'.repeat(WIDTH)

const COL_PKG = 28
const COL_VER = 12
const COL_LATEST = 12
const COL_RANGE = Math.max(WIDTH - COL_PKG - COL_VER - COL_LATEST - 6, 20)

interface Column {
  text: string
  width: number
}

/**
 * Word-wraps text, hard-breaking any word too long to fit a line of its own.
 * Measures with String.length: names, versions and ranges are ASCII, and the only
 * symbols this file adds (⚠ — ─) occupy one UTF-16 unit each.
 *
 * Control characters are removed first. This text comes from lockfiles and
 * registry manifests, and an escape sequence in a range could rewrite earlier
 * output, hiding a conflict, or drive the terminal.
 * @param {string} text The text to wrap; surrounding spaces add nothing to a line.
 * @param {number} width Maximum line length.
 * @returns {string[]} The wrapped lines; at least one.
 */
function wrap(text: string, width: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of text.replace(/\p{Cc}/gu, '').split(' ')) {
    if (line !== '') line += ' '
    if (word.length > width) {
      for (const char of word) {
        if (line.length >= width) {
          lines.push(line.trimEnd())
          line = ''
        }
        line += char
      }
    } else if (word !== '' && line.length + word.length > width) {
      lines.push(line.trimEnd())
      line = word
    } else {
      line += word
    }
  }
  lines.push(line.trimEnd())
  return lines
}

/**
 * Word-wraps text, repeating its leading spaces on every line.
 * @param {string} text The text to wrap.
 * @param {number} width Maximum line length, indent included.
 * @returns {string[]} The wrapped lines; at least one.
 */
function wrapIndented(text: string, width: number): string[] {
  const indent = text.length - text.trimStart().length
  return wrap(text, width - indent).map(line => ' '.repeat(indent) + line)
}

/**
 * A line buffer laid out to the terminal width. Text and columns have a method
 * each: one method taking either admitted a call with no columns at all, and
 * telling them apart needed a cast.
 */
interface Ui {
  line: (text: string) => void
  row: (...columns: [Column, ...Column[]]) => void
  toString: () => string
}

/**
 * Creates a line buffer that lays text out to the current terminal width.
 * @returns {Ui} The buffer's writers and renderer.
 */
function makeUi(): Ui {
  const lines: string[] = []
  return {
    /**
     * Appends text wrapped to the full width, its indent repeated on every line.
     * @param {string} text The text.
     * @returns {void}
     */
    line(text: string): void {
      lines.push(...wrapIndented(text, WIDTH))
    },
    /**
     * Appends columns that wrap independently within their own widths.
     *
     * Every column but the last wraps one short of its width. Filled to the
     * edge, a long name ran straight into the version beside it and read as a
     * different name or version.
     * @param {[Column, ...Column[]]} columns The row's columns; at least one.
     * @returns {void}
     */
    row(...columns: [Column, ...Column[]]): void {
      const cells = columns.map((column, position) =>
        wrapIndented(column.text, position < columns.length - 1 ? column.width - 1 : column.width)
      )
      const height = Math.max(...cells.map(cell => cell.length))
      for (let index = 0; index < height; index += 1) {
        const parts = columns.map((column, position) =>
          (cells[position]?.[index] ?? '').padEnd(column.width)
        )
        lines.push(parts.join('').trimEnd())
      }
    },
    toString: () => lines.join('\n')
  }
}

/**
 * Renders a single package row into a layout.
 * @param {Ui} ui The layout to write into.
 * @param {RangeEntry} entry The range entry to render.
 * @param {string} latestVersion Latest known version string for the package.
 * @param {string} prefix Optional prefix prepended to the package name column.
 * @returns {void}
 */
function renderPackageRow(ui: Ui, entry: RangeEntry, latestVersion: string, prefix = '  '): void {
  ui.row(
    { text: prefix + entry.package, width: COL_PKG },
    { text: entry.version, width: COL_VER },
    { text: latestVersion, width: COL_LATEST },
    { text: entry.range, width: COL_RANGE }
  )
}

/**
 * Resolves the display text for a safe-range cell.
 * @param {RangeAnalysis} analysis One side of a target's analysis.
 * @returns {string} Display string for the safe-range cell.
 */
function safeRangeText(analysis: RangeAnalysis): string {
  const { verdict } = analysis
  switch (verdict.kind) {
    case 'range':
      return verdict.range
    case 'conflict':
      return '⚠  conflict — no safe range'
    default:
      // `none`: no declared range parses, or none was declared at all.
      return analysis.invalid.length > 0
        ? '— (no parseable constraints)'
        : '— (no constraints found)'
  }
}

/**
 * Renders a single analysis target section as a formatted string.
 *
 * A row's Latest column falls back to the package's own latest version: the
 * latest ranges hold only releases that still declare the constraint, so the
 * upgrade that drops it showed as unknown. --all matches by name and version,
 * since matching by name hid an unconstrained copy of a constrained package.
 * Packages are looked up through one map: a scan of the whole list per row made
 * rendering quadratic, nearly a second per target at 20,000 packages.
 * @param {AnalysisTarget} target The analysis target to render.
 * @param {Package[]} allPackages All packages in the lockfile.
 * @param {boolean} showAll Whether to include packages with no constraint declaration.
 * @returns {string} Formatted multi-line string for the target section.
 */
function renderTarget(target: AnalysisTarget, allPackages: Package[], showAll: boolean): string {
  const ui = makeUi()
  const { installed, latest } = target
  const totalDeclaring = installed.ranges.length

  ui.line(`  ${target.name} (${target.source})   ${totalDeclaring} package(s) declare a constraint`)
  ui.line(`  ${'─'.repeat(Math.max(WIDTH - 4, 0))}`)

  const labelInstalled = `  Safe ${target.name} range (installed):`
  const labelLatest = `  Safe ${target.name} range (latest):`
  const labelWidth = Math.max(labelInstalled.length, labelLatest.length) + 2
  const valueWidth = Math.max(WIDTH - labelWidth, 30)

  ui.row(
    { text: labelInstalled, width: labelWidth },
    { text: safeRangeText(installed), width: valueWidth }
  )
  ui.row(
    { text: labelLatest, width: labelWidth },
    { text: safeRangeText(latest), width: valueWidth }
  )

  if (installed.ranges.length > 0) {
    ui.line('')
    ui.line('  Declared constraints (installed):')
    ui.row(
      { text: '  Package', width: COL_PKG },
      { text: 'Installed', width: COL_VER },
      { text: 'Latest', width: COL_LATEST },
      { text: 'Range', width: COL_RANGE }
    )
    const latestByPkg = new Map(latest.ranges.map(r => [r.package, r]))
    const byId = new Map(allPackages.map(p => [`${p.name}@${p.version}`, p]))
    for (const entry of installed.ranges) {
      // The row's own package first: by name, a git or file copy showed the
      // latest release of a registry package that merely shares its name.
      const own = byId.get(`${entry.package}@${entry.version}`)
      const latestVersion =
        typeof own === 'undefined' ? latestByPkg.get(entry.package)?.version : own.latest?.version
      renderPackageRow(ui, entry, latestVersion ?? '—')
    }
  }

  if (installed.verdict.kind === 'conflict') {
    const { conflicts } = installed.verdict
    ui.line('')
    ui.line(`  ⚠  Conflicts at installed (${conflicts.length} package(s) cause conflict):`)
    for (const entry of conflicts) {
      renderPackageRow(ui, entry, '—', '  ⚠  ')
    }
  }

  if (latest.verdict.kind === 'conflict') {
    const { conflicts } = latest.verdict
    ui.line('')
    ui.line(`  ⚠  Conflicts at latest (${conflicts.length} package(s) block upgrade):`)
    const rangesByPkg = new Map(installed.ranges.map(r => [r.package, r]))
    for (const entry of conflicts) {
      const declared = rangesByPkg.get(entry.package)
      // columns intentionally inverted: installed in COL_VER, latest in COL_LATEST
      // to show which latest version is blocked by the installed range
      ui.row(
        { text: `  ⚠  ${entry.package}`, width: COL_PKG },
        { text: declared?.version ?? '—', width: COL_VER },
        { text: entry.version, width: COL_LATEST },
        { text: entry.range, width: COL_RANGE }
      )
    }
  }

  const invalid = [...installed.invalid, ...latest.invalid]
  if (invalid.length > 0) {
    ui.line('')
    ui.line(`  ⚠  Unparseable ranges (${invalid.length} package(s), excluded from analysis):`)
    for (const entry of invalid) {
      renderPackageRow(ui, entry, '—', '  ⚠  ')
    }
  }

  if (showAll) {
    const constrained = new Set(installed.ranges.map(r => `${r.package}@${r.version}`))
    const unconstrained = allPackages.filter(p => !constrained.has(`${p.name}@${p.version}`))
    if (unconstrained.length > 0) {
      ui.line('')
      ui.line('  All packages (no constraint declared):')
      ui.row(
        { text: '  Package', width: COL_PKG },
        { text: 'Installed', width: COL_VER },
        { text: 'Latest', width: COL_LATEST },
        { text: 'Range', width: COL_RANGE }
      )
      for (const pkg of unconstrained) {
        ui.row(
          { text: `  ${pkg.name}`, width: COL_PKG },
          { text: pkg.version, width: COL_VER },
          { text: pkg.latest?.version ?? '—', width: COL_LATEST },
          { text: '—', width: COL_RANGE }
        )
      }
    }
  }

  return ui.toString()
}

/**
 * Renders the full analysis output as formatted tables.
 * JSON is built by the CLI, which holds the unresolved lookups it must carry.
 * @param {AnalysisTarget[]} targets Analysis targets to include in the output.
 * @param {Package[]} packages Full package list for the count and --all rendering.
 * @param {string} lockfileName Filename of the detected lockfile.
 * @param {string} manager Package manager name (npm, yarn, pnpm).
 * @param {boolean} showAll Whether to include packages with no constraint declaration.
 * @returns {string} The formatted output string.
 */
export function renderOutput(
  targets: AnalysisTarget[],
  packages: Package[],
  lockfileName: string,
  manager: string,
  showAll: boolean
): string {
  const ui = makeUi()

  ui.line(`semver-ranger — analyzing ${packages.length} packages`)
  ui.line('')
  ui.row({ text: '  Lockfile:', width: 14 }, { text: `${lockfileName} (${manager})`, width: 60 })
  ui.row(
    { text: '  Targets:', width: 14 },
    {
      text:
        targets.map(t => t.name).join(', ') !== '' ? targets.map(t => t.name).join(', ') : 'none',
      width: 60
    }
  )
  ui.line('')
  ui.line(SEP)

  const parts = [ui.toString()]

  for (const target of targets) {
    parts.push('')
    parts.push(renderTarget(target, packages, showAll))
    parts.push(SEP)
  }

  return parts.join('\n')
}
