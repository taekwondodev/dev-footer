// The HUD below the subagent list: a blank row, then a two-by-two grid. The left column
// is place (primary on row 1, secondary on row 2), the right column is the model and its
// telemetry, right-aligned. Icons carry one calm hue and values carry luminance; any other
// color marks state.
import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { hyperlink, truncateToWidth } from '@earendil-works/pi-tui'
import { contextColor, oneLine, plainWidth } from './header.ts'
import type { Diff, PullRequest, PullRequestState } from './repo.ts'

// Rex maps these glyphs to JetBrainsMono Nerd Font (not Mono). Each icon takes one
// column, then two spaces for its overhang and the gap; dev's ADR 0006 records the font.
export const ICON = {
  folder: '\u{f07b}',
  branch: '\u{f418}',
  pullRequest: '\u{f407}',
  worktrees: '\u{f0645}',
  context: '\u{ee9c}',
  warm: '\u{f0954}',
  cold: '\u{f0717}',
} as const

const ICON_GAP = '  '
const ICON_WIDTH = 3
const GROUP_GAP = '   '
const GROUP_GAP_WIDTH = 3
const SPARK_LEVELS = '⡀⣀⣄⣤⣦⣶⣷⣿'
const BAR = { full: '━', empty: '─' } as const
const NARROW = 100
// Pine in rose-pine-moon: the calm hue of icons and of the context gauge at rest.
const CALM: ThemeColor = 'syntaxType'
export const CACHE_EXPIRING_MS = 60_000
const PULL_REQUEST_COLOR: Record<PullRequestState, ThemeColor> = {
  open: 'warning',
  draft: 'muted',
  merged: 'syntaxKeyword',
  closed: 'error',
}

export interface Place {
  readonly folder: string
  readonly repoUrl?: string
  readonly branch?: string
  readonly pullRequest?: PullRequest
  readonly diff?: Diff
  readonly worktrees: number
  readonly session?: string
  readonly model?: string
  readonly thinking?: string
}

export type CacheClock = { readonly remainingMs: number } | 'cold' | undefined

export interface Telemetry {
  readonly context?: { readonly percent: number | null }
  readonly cost: number
  readonly cacheHit?: number
  readonly clock: CacheClock
  readonly runs: readonly number[]
}

interface Cell {
  readonly text: string
  readonly width: number
}

const EMPTY_CELL: Cell = { text: '', width: 0 }

// Each level drops one more element, in the order of the HUD decision; a frame uses the
// first level at which both rows fit, so the grid keeps one shape. Below 100 columns the
// grid starts at the compact level.
interface Detail {
  readonly secondary: boolean
  readonly pullRequest: boolean
  readonly cacheHit: boolean
  readonly spark: boolean
  readonly gauge: number
  readonly cost: boolean
  readonly diff: boolean
  readonly thinking: boolean
}
const FULL: Detail = { secondary: true, pullRequest: true, cacheHit: true, spark: true, gauge: 10, cost: true, diff: true, thinking: true }
const COMPACT: Detail = { ...FULL, secondary: false, pullRequest: false, cacheHit: false, spark: false, gauge: 6 }
const DETAILS: readonly Detail[] = [
  FULL,
  COMPACT,
  { ...COMPACT, cost: false },
  { ...COMPACT, cost: false, diff: false },
  { ...COMPACT, cost: false, diff: false, gauge: 0 },
  { ...COMPACT, cost: false, diff: false, gauge: 0, thinking: false },
]

export function formatClock(ms: number): string {
  const seconds = Math.ceil(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

const link = (text: string, url: string | undefined, linked: boolean): string =>
  url !== undefined && linked ? hyperlink(text, url) : text

const icon = (theme: Theme, glyph: string, color: ThemeColor = CALM): string => theme.fg(color, glyph) + ICON_GAP

function spreadWidth(leftWidth: number, rightWidth: number, width: number): number {
  if (rightWidth === 0) return leftWidth
  return leftWidth + Math.max(2, width - leftWidth - rightWidth) + rightWidth
}

function spread(left: Cell, right: Cell, width: number): string {
  if (right.width === 0) return left.text
  return left.text + ' '.repeat(Math.max(2, width - left.width - right.width)) + right.text
}

export const contextTone = contextColor

export function contextBar(theme: Theme, percent: number, cells: number): string {
  const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * cells)
  return theme.fg(contextTone(percent) ?? CALM, BAR.full.repeat(filled)) + theme.fg('border', BAR.empty.repeat(cells - filled))
}

// The latest run stands out from the history.
export function sparkline(theme: Theme, runs: readonly number[]): string {
  let peak = 0
  for (let i = 0; i < runs.length; i++) if (runs[i]! > peak) peak = runs[i]!
  const lastIndex = runs.length - 1
  const scale = SPARK_LEVELS.length - 1
  let head = ''
  for (let i = 0; i < lastIndex; i++) {
    head += SPARK_LEVELS[peak === 0 ? 0 : Math.round((runs[i]! / peak) * scale)]!
  }
  const tail = SPARK_LEVELS[peak === 0 ? 0 : Math.round((runs[lastIndex]! / peak) * scale)]!
  return theme.fg('muted', head) + theme.fg('success', tail)
}

function joinCells(parts: readonly Cell[], gap: string, gapWidth: number): Cell {
  if (parts.length === 0) return EMPTY_CELL
  if (parts.length === 1) return parts[0]!
  let text = parts[0]!.text
  let width = parts[0]!.width
  for (let i = 1; i < parts.length; i++) {
    text += gap + parts[i]!.text
    width += gapWidth + parts[i]!.width
  }
  return { text, width }
}

function placeLeft(theme: Theme, place: Place, detail: Detail, linked: boolean): Cell {
  const parts: Cell[] = [
    {
      text: link(icon(theme, ICON.folder) + theme.bold(theme.fg('text', place.folder)), place.repoUrl, linked),
      width: ICON_WIDTH + plainWidth(place.folder),
    },
  ]
  if (place.branch !== undefined) {
    const url = place.repoUrl === undefined ? undefined : `${place.repoUrl}/tree/${encodeURI(place.branch)}`
    parts.push({
      text: link(icon(theme, ICON.branch, 'accent') + theme.fg('text', place.branch), url, linked),
      width: ICON_WIDTH + plainWidth(place.branch),
    })
  }
  const pr = place.pullRequest
  if (detail.pullRequest && pr !== undefined) {
    const color = PULL_REQUEST_COLOR[pr.state]
    const label = `#${pr.number}`
    parts.push({
      text: link(icon(theme, ICON.pullRequest, color) + theme.fg(color, label), pr.url, linked),
      width: ICON_WIDTH + label.length,
    })
  }
  const diff = place.diff
  if (detail.diff && diff !== undefined && (diff.added > 0 || diff.removed > 0)) {
    const plus = `+${diff.added}`
    const minus = `−${diff.removed}`
    parts.push({
      text: `${theme.fg('toolDiffAdded', plus)} ${theme.fg('toolDiffRemoved', minus)}`,
      width: plus.length + 1 + minus.length,
    })
  }
  return joinCells(parts, GROUP_GAP, GROUP_GAP_WIDTH)
}

function placeRight(theme: Theme, place: Place, detail: Detail): Cell {
  const parts: Cell[] = []
  if (place.model !== undefined) parts.push({ text: theme.fg('text', place.model), width: plainWidth(place.model) })
  if (detail.thinking && place.thinking !== undefined) {
    parts.push({
      text: theme.getThinkingBorderColor(place.thinking as Parameters<Theme['getThinkingBorderColor']>[0])(place.thinking),
      width: plainWidth(place.thinking),
    })
  }
  return joinCells(parts, ICON_GAP, 2)
}

function secondaryLeft(theme: Theme, place: Place, detail: Detail): Cell {
  if (!detail.secondary) return EMPTY_CELL
  const parts: Cell[] = []
  if (place.session !== undefined) {
    parts.push({ text: theme.italic(theme.fg('muted', place.session)), width: plainWidth(place.session) })
  }
  if (place.worktrees > 0) {
    const count = `${place.worktrees}`
    parts.push({ text: icon(theme, ICON.worktrees) + theme.fg('muted', count), width: ICON_WIDTH + count.length })
  }
  return joinCells(parts, GROUP_GAP, GROUP_GAP_WIDTH)
}

function clockCell(theme: Theme, clock: CacheClock): Cell | undefined {
  if (clock === undefined) return undefined
  if (clock === 'cold') return { text: icon(theme, ICON.cold, 'dim') + theme.fg('dim', 'stale'), width: ICON_WIDTH + 5 }
  const tone = clock.remainingMs < CACHE_EXPIRING_MS ? 'warning' : 'success'
  const label = formatClock(clock.remainingMs)
  return { text: icon(theme, ICON.warm, tone) + theme.fg('muted', label), width: ICON_WIDTH + label.length }
}

interface TelemetryParts {
  readonly prefix: Cell
  readonly clock: Cell | undefined
  readonly suffix: Cell
  readonly combined: Cell
}

function telemetryRightParts(theme: Theme, telemetry: Telemetry, detail: Detail): TelemetryParts {
  const before: Cell[] = []
  const percent = telemetry.context?.percent
  if (telemetry.context !== undefined) {
    let group = icon(theme, ICON.context)
    let width = ICON_WIDTH
    if (detail.gauge > 0) {
      group += `${contextBar(theme, percent ?? 0, detail.gauge)} `
      width += detail.gauge + 1
    }
    if (percent === null || percent === undefined) {
      group += theme.fg('dim', '?')
      width += 1
    } else {
      const label = `${Math.round(percent)}%`
      group += theme.fg(contextTone(percent) ?? 'text', label)
      width += label.length
    }
    before.push({ text: group, width })
  }
  if (detail.cost && telemetry.cost > 0) {
    const label = `$${telemetry.cost.toFixed(2)}`
    before.push({ text: theme.fg('text', label), width: label.length })
  }
  if (detail.cacheHit && telemetry.cacheHit !== undefined) {
    const label = `${telemetry.cacheHit.toFixed(1)}%`
    before.push({ text: theme.fg('muted', label), width: label.length })
  }
  const prefix = joinCells(before, GROUP_GAP, GROUP_GAP_WIDTH)
  const clock = clockCell(theme, telemetry.clock)
  const suffix: Cell =
    detail.spark && telemetry.runs.length > 0 ? { text: sparkline(theme, telemetry.runs), width: telemetry.runs.length } : EMPTY_CELL

  const groups: Cell[] = []
  if (prefix.width > 0) groups.push(prefix)
  if (clock !== undefined) groups.push(clock)
  if (suffix.width > 0) groups.push(suffix)
  return { prefix, clock, suffix, combined: joinCells(groups, GROUP_GAP, GROUP_GAP_WIDTH) }
}

// Folder, branch, session and links come from the checkout, git and gh: drawn on one row,
// with no control character that could drive the terminal.
export function sanitizePlace(place: Place): Place {
  return {
    folder: oneLine(place.folder),
    ...(place.repoUrl === undefined ? {} : { repoUrl: oneLine(place.repoUrl) }),
    ...(place.branch === undefined ? {} : { branch: oneLine(place.branch) }),
    ...(place.pullRequest === undefined
      ? {}
      : {
          pullRequest: {
            number: place.pullRequest.number,
            url: oneLine(place.pullRequest.url),
            state: place.pullRequest.state,
          },
        }),
    ...(place.diff === undefined ? {} : { diff: place.diff }),
    worktrees: place.worktrees,
    ...(place.session === undefined ? {} : { session: oneLine(place.session) }),
    ...(place.model === undefined ? {} : { model: oneLine(place.model) }),
    ...(place.thinking === undefined ? {} : { thinking: oneLine(place.thinking) }),
  }
}

export function hudRows(
  theme: Theme,
  untrusted: Place,
  telemetry: Telemetry,
  width: number,
  linked = true,
  sanitized = false,
): string[] {
  const place = sanitized ? untrusted : sanitizePlace(untrusted)
  const startIndex = width < NARROW ? 1 : 0
  let lastR1L: Cell | undefined
  let lastR1R: Cell | undefined
  let lastR2L: Cell | undefined
  let lastR2R: Cell | undefined
  for (let i = startIndex; i < DETAILS.length; i++) {
    const detail = DETAILS[i]!
    const r1L = placeLeft(theme, place, detail, linked)
    const r1R = placeRight(theme, place, detail)
    const r2L = secondaryLeft(theme, place, detail)
    const r2R = telemetryRightParts(theme, telemetry, detail).combined
    if (spreadWidth(r1L.width, r1R.width, width) <= width && spreadWidth(r2L.width, r2R.width, width) <= width) {
      return ['', spread(r1L, r1R, width), spread(r2L, r2R, width)]
    }
    lastR1L = r1L
    lastR1R = r1R
    lastR2L = r2L
    lastR2R = r2R
  }
  const r1 = spread(lastR1L!, lastR1R!, width)
  const r2 = spread(lastR2L!, lastR2R!, width)
  return ['', truncateToWidth(r1, width, '…'), truncateToWidth(r2, width, '…')]
}

interface ClockFastPath {
  readonly theme: Theme
  readonly width: number
  readonly place: Place
  readonly contextPercent: number | null | undefined
  readonly hasContext: boolean
  readonly cost: number
  readonly cacheHit: number | undefined
  readonly runs: readonly number[]
  readonly row1: string
  readonly secLeft: Cell
  readonly prefix: string
  readonly suffix: string
  readonly fixedRightWidth: number
  readonly clockWidth: number
}

// Reuses Row 1 and static Row 2 segments across 1-second cache-clock ticks when only the
// clock label changes and its display width stays constant. Callers must pass a `place`
// already cleaned with `sanitizePlace()`.
export function createHudRenderer(): {
  render(theme: Theme, place: Place, telemetry: Telemetry, width: number): string[]
  invalidate(): void
} {
  let fast: ClockFastPath | undefined
  return {
    invalidate(): void {
      fast = undefined
    },
    render(theme: Theme, place: Place, telemetry: Telemetry, width: number): string[] {
      const hasContext = telemetry.context !== undefined
      const contextPercent = telemetry.context?.percent
      if (
        fast !== undefined &&
        fast.theme === theme &&
        fast.width === width &&
        fast.place === place &&
        fast.hasContext === hasContext &&
        fast.contextPercent === contextPercent &&
        fast.cost === telemetry.cost &&
        fast.cacheHit === telemetry.cacheHit &&
        fast.runs === telemetry.runs &&
        telemetry.clock !== undefined
      ) {
        const nextClock = clockCell(theme, telemetry.clock)!
        if (nextClock.width === fast.clockWidth) {
          const right: Cell = {
            text: fast.prefix + nextClock.text + fast.suffix,
            width: fast.fixedRightWidth + nextClock.width,
          }
          return ['', fast.row1, spread(fast.secLeft, right, width)]
        }
      }

      const startIndex = width < NARROW ? 1 : 0
      let lastR1L: Cell | undefined
      let lastR1R: Cell | undefined
      let lastR2L: Cell | undefined
      let lastR2R: Cell | undefined
      for (let i = startIndex; i < DETAILS.length; i++) {
        const detail = DETAILS[i]!
        const r1L = placeLeft(theme, place, detail, true)
        const r1R = placeRight(theme, place, detail)
        const r2L = secondaryLeft(theme, place, detail)
        const tele = telemetryRightParts(theme, telemetry, detail)
        if (
          spreadWidth(r1L.width, r1R.width, width) <= width &&
          spreadWidth(r2L.width, tele.combined.width, width) <= width
        ) {
          const row1 = spread(r1L, r1R, width)
          const row2 = spread(r2L, tele.combined, width)
          if (tele.clock !== undefined) {
            const prefix = tele.prefix.width > 0 ? tele.prefix.text + GROUP_GAP : ''
            const suffix = tele.suffix.width > 0 ? GROUP_GAP + tele.suffix.text : ''
            const fixedRightWidth =
              (tele.prefix.width > 0 ? tele.prefix.width + GROUP_GAP_WIDTH : 0) +
              (tele.suffix.width > 0 ? GROUP_GAP_WIDTH + tele.suffix.width : 0)
            fast = {
              theme,
              width,
              place,
              contextPercent,
              hasContext,
              cost: telemetry.cost,
              cacheHit: telemetry.cacheHit,
              runs: telemetry.runs,
              row1,
              secLeft: r2L,
              prefix,
              suffix,
              fixedRightWidth,
              clockWidth: tele.clock.width,
            }
          } else {
            fast = undefined
          }
          return ['', row1, row2]
        }
        lastR1L = r1L
        lastR1R = r1R
        lastR2L = r2L
        lastR2R = tele.combined
      }
      fast = undefined
      return ['', truncateToWidth(spread(lastR1L!, lastR1R!, width), width, '…'), truncateToWidth(spread(lastR2L!, lastR2R!, width), width, '…')]
    },
  }
}
