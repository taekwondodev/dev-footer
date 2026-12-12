// The subagent list below the editor: one aligned row per child of the current batch, leaves under their coordinator, at most five
// rows; running commands follow the live rows, then settled rows, overflow and blocking notices.
import type { Theme } from '@earendil-works/pi-coding-agent'
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import {
  contextColor,
  duration,
  glyph,
  plainWidth,
  shortModel,
  SPINNER,
  STATUS_ORDER,
  STATUS_WORDS,
  type Status,
  taskText,
  title,
} from './header.ts'
import { type Child, isActive, type WorkView } from './view.ts'

export const LIST_ROWS = 5
const NARROW = 100
const TASK_COLUMNS = { wide: 34, narrow: 18 } as const
const MIN_TASK = 8
const MIN_NOTE = 6
// Cells kept for a state note (retrying, failed) before the task gives up any of its column.
const NOTE_RESERVE = 14
const LEAF = '   └ '
const LEAF_WIDTH = 5

// Running work keeps its start order so rows do not jump; settled work puts the latest first,
// so the overflow hides the oldest.
const byStatus = (left: Child, right: Child): number =>
  STATUS_ORDER[left.status] - STATUS_ORDER[right.status] ||
  (isActive(left)
    ? left.startedAt - right.startedAt
    : (right.completedAt ?? right.startedAt) - (left.completedAt ?? left.startedAt))

export interface OrderedRow {
  readonly child: Child
  readonly leaf: boolean
  readonly live: boolean
}

// Roots by status, each followed by its own leaves by status. A group with a running leaf ranks
// by its most active member, so a settled coordinator never hides live work below finished rows.
export function ordered(children: readonly Child[]): OrderedRow[] {
  const ids = new Set<string>()
  for (const child of children) ids.add(child.id)

  const roots: Child[] = []
  const leavesByParent = new Map<string, Child[]>()
  for (const child of children) {
    if (child.parent === undefined || !ids.has(child.parent)) {
      roots.push(child)
    } else {
      const list = leavesByParent.get(child.parent)
      if (list === undefined) leavesByParent.set(child.parent, [child])
      else list.push(child)
    }
  }

  const rankByRoot = new Map<string, number>()
  for (const root of roots) {
    let best = STATUS_ORDER[root.status]
    const leaves = leavesByParent.get(root.id)
    if (leaves !== undefined) {
      for (const leaf of leaves) {
        const order = STATUS_ORDER[leaf.status]
        if (order < best) best = order
      }
    }
    rankByRoot.set(root.id, best)
  }

  roots.sort((left, right) => rankByRoot.get(left.id)! - rankByRoot.get(right.id)! || byStatus(left, right))

  const result: OrderedRow[] = []
  for (const root of roots) {
    const live = rankByRoot.get(root.id)! <= STATUS_ORDER.waiting
    result.push({ child: root, leaf: false, live })
    const leaves = leavesByParent.get(root.id)
    if (leaves !== undefined) {
      leaves.sort(byStatus)
      for (const child of leaves) result.push({ child, leaf: true, live })
    }
  }
  return result
}

const elapsed = (child: Child, now: number): number => (child.completedAt ?? now) - child.startedAt

interface Cell {
  readonly text: string
  readonly width: number
}

function rightColumn(theme: Theme, child: Child, narrow: boolean, now: number, dot: string): Cell {
  let text = ''
  let width = 0
  const append = (part: string, partWidth: number): void => {
    if (width > 0) {
      text += dot
      width += 3
    }
    text += part
    width += partWidth
  }
  if (!narrow && child.model !== undefined) {
    const model = shortModel(child.model)
    append(theme.fg('muted', model), plainWidth(model))
  }
  const turns = `↻ ${child.turns}`
  append(theme.fg('muted', turns), turns.length)
  const percent = child.context?.percent
  if (!narrow && typeof percent === 'number') {
    const color = child.status === 'running' ? contextColor(percent) : undefined
    const label = `${Math.round(percent)}%`
    append(theme.fg(color ?? 'muted', label), label.length)
  }
  const time = duration(elapsed(child, now))
  append(theme.fg('muted', time), time.length)
  return { text, width }
}

function fitPlain(text: string, textWidth: number, limit: number): Cell {
  if (textWidth <= limit) return { text, width: textWidth }
  const cut = truncateToWidth(text, limit, '…')
  return { text: cut, width: plainWidth(cut) }
}

// The list stays calm while work progresses normally: only exception states (retrying, failed)
// surface beside the task; ordinary tool/thinking/writing activity stays in the ctrl+o trail.
function noteOf(theme: Theme, child: Child): { readonly text: string; readonly width: number; readonly paint: (text: string) => string } | undefined {
  if (child.status === 'running' && child.activity?.kind === 'retrying') {
    const detail = child.activity.message.trim()
    const text = detail === '' ? 'retrying' : `retrying: ${detail}`
    return {
      text,
      width: plainWidth(text),
      paint: value => theme.fg('warning', value),
    }
  }
  // The list shows state only: a failure is its status word, its reason is in the transcript.
  if (child.status === 'failed') return { text: STATUS_WORDS.failed, width: STATUS_WORDS.failed.length, paint: value => theme.fg('error', value) }
  return undefined
}

interface Columns {
  readonly lead: number
  readonly task: number
}

// A compiled row is either static for the entire second, or splits around a 1-cell spinner
// glyph so the 9/10 spinner-only frames per second do a single string concat.
type RowTemplate =
  | { readonly kind: 'static'; readonly line: string }
  | { readonly kind: 'spinner'; readonly before: string; readonly after: string }
  | { readonly kind: 'truncated-spinner'; readonly before: string; readonly after: string; readonly width: number }

function compileChildRow(
  theme: Theme,
  row: { readonly child: Child; readonly leaf: boolean },
  columns: Columns,
  width: number,
  now: number,
  dot: string,
  leafStyled: string,
): RowTemplate {
  const { child, leaf } = row
  const narrow = width < NARROW
  const childTitle = title(child)
  const titleWidth = plainWidth(childTitle)
  const rawLeadWidth = (leaf ? LEAF_WIDTH : 0) + 3 + titleWidth
  const leadPad = rawLeadWidth < columns.lead ? ' '.repeat(columns.lead - rawLeadWidth) : ''
  const leadWidth = rawLeadWidth + leadPad.length
  const leadAfterGlyph = `  ${theme.bold(theme.fg(isActive(child) ? 'accent' : 'muted', childTitle))}${leadPad}`

  const right = rightColumn(theme, child, narrow, now, dot)
  // Cells left for the task and any state note, each preceded by its gap.
  const room = width - right.width - 2 - leadWidth
  const task = taskText(child.taskId)
  const taskW = plainWidth(task)
  const note = noteOf(theme, child)
  let middle = ''
  let leftWidth = leadWidth
  if (note === undefined) {
    const taskColumns = Math.min(taskW, Math.max(0, room - 2))
    if (taskColumns > 0) {
      const fitted = fitPlain(task, taskW, taskColumns)
      middle = `  ${theme.fg('muted', fitted.text)}`
      leftWidth += 2 + fitted.width
    }
  } else {
    const noteNeed = 3 + Math.min(NOTE_RESERVE, note.width)
    // The task keeps its column while the note has its reserve; past that the task is
    // cut first, down to a readable minimum, and the note takes whatever is left.
    let taskColumns = Math.min(columns.task, taskW)
    if (2 + taskColumns + noteNeed > room) taskColumns = Math.max(0, room - 2 - noteNeed)
    if (taskColumns < MIN_TASK) taskColumns = Math.min(taskW, MIN_TASK, Math.max(0, room - 2))
    const aligned = 2 + columns.task + noteNeed <= room ? columns.task : taskColumns
    let used = 0
    if (taskColumns > 0) {
      const fitted = fitPlain(task, taskW, taskColumns)
      const taskPad = aligned > fitted.width ? ' '.repeat(aligned - fitted.width) : ''
      middle = `  ${theme.fg('muted', fitted.text + taskPad)}`
      leftWidth += 2 + fitted.width + taskPad.length
      used = 2 + Math.max(aligned, taskColumns)
    }
    const noteRoom = room - used - 3
    if (noteRoom >= Math.min(MIN_NOTE, note.width)) {
      const fittedNote = fitPlain(note.text, note.width, noteRoom)
      middle += `   ${note.paint(fittedNote.text)}`
      leftWidth += 3 + fittedNote.width
    }
  }
  const gap = Math.max(2, width - leftWidth - right.width)
  const tail = `${leadAfterGlyph}${middle}${' '.repeat(gap)}${right.text}`
  const fits = leftWidth + gap + right.width <= width
  const before = leaf ? leafStyled : ''

  if (child.status === 'running') {
    return fits
      ? { kind: 'spinner', before, after: tail }
      : { kind: 'truncated-spinner', before, after: tail, width }
  }
  const line = `${before}${glyph(theme, child.status, 0)}${tail}`
  return { kind: 'static', line: fits ? line : truncateToWidth(line, width, '…') }
}

function renderTemplate(template: RowTemplate, spinnerGlyph: string): string {
  if (template.kind === 'static') return template.line
  const line = template.before + spinnerGlyph + template.after
  return template.kind === 'spinner' ? line : truncateToWidth(line, template.width, '…')
}

function overflowRow(theme: Theme, hidden: readonly Child[]): string {
  const counts = new Map<Status, number>()
  for (const child of hidden) counts.set(child.status, (counts.get(child.status) ?? 0) + 1)
  const words = [...counts]
    .toSorted(([left], [right]) => STATUS_ORDER[left] - STATUS_ORDER[right])
    .map(([status, count]) => `${count} ${STATUS_WORDS[status]}`)
  return theme.bold(theme.fg('muted', `+${hidden.length}`)) + theme.fg('dim', `  ${words.join(' · ')}`)
}

const notice = (theme: Theme, text: string): string => theme.fg('warning', `${theme.bold('!')}  ${text}`)

// A quiet command has printed nothing for a while; dev reports it so the user can check on it.
function commandsRow(theme: Theme, commands: WorkView['commands']): string {
  const { running, quiet } = commands
  const row = theme.fg('muted', `${running} ${running === 1 ? 'command' : 'commands'} running`)
  if (quiet.length === 0) return row
  const silent = quiet.map(command => taskText(command.taskId)).join(', ')
  return row + theme.fg('dim', ' · ') + theme.fg('warning', `quiet: ${silent}`)
}

function clampLine(line: string, width: number): string {
  return visibleWidth(line) <= width ? line : truncateToWidth(line, width, '…')
}

function compileTemplates(
  theme: Theme,
  view: WorkView,
  width: number,
  now: number,
  rows: readonly OrderedRow[],
): RowTemplate[] {
  const shown = rows.slice(0, LIST_ROWS)
  const hidden = rows.slice(LIST_ROWS).map(row => row.child)
  let maxLead = 0
  let maxTask = 0
  for (const { child, leaf } of shown) {
    const lead = (leaf ? LEAF_WIDTH : 0) + 3 + plainWidth(title(child))
    if (lead > maxLead) maxLead = lead
    const task = plainWidth(taskText(child.taskId))
    if (task > maxTask) maxTask = task
  }
  const columns: Columns = {
    lead: maxLead,
    task: Math.min(width < NARROW ? TASK_COLUMNS.narrow : TASK_COLUMNS.wide, maxTask),
  }
  const dot = theme.fg('dim', ' · ')
  const leafStyled = theme.fg('dim', LEAF)
  const templates: RowTemplate[] = shown.map(row => compileChildRow(theme, row, columns, width, now, dot, leafStyled))
  const commands = view.commands.running
  // Running commands close the live rows, above the settled ones and the overflow.
  if (commands > 0) {
    const firstSettled = shown.findIndex(row => !row.live)
    templates.splice(firstSettled === -1 ? shown.length : firstSettled, 0, {
      kind: 'static',
      line: clampLine(commandsRow(theme, view.commands), width),
    })
  }
  if (hidden.length > 0) templates.push({ kind: 'static', line: clampLine(overflowRow(theme, hidden), width) })
  if (view.blocks.agentsBlocked)
    templates.push({ kind: 'static', line: clampLine(notice(theme, 'subscription exhausted: new agents blocked'), width) })
  if (view.blocks.reactivationSuspended)
    templates.push({ kind: 'static', line: clampLine(notice(theme, 'lead failed: automatic reactivation suspended'), width) })
  return templates
}

export function listRows(
  theme: Theme,
  view: WorkView | undefined,
  width: number,
  now: number,
  frame = 0,
  preordered?: readonly OrderedRow[],
): string[] {
  if (view === undefined || width <= 0) return []
  const rows = preordered ?? ordered(view.children)
  const templates = compileTemplates(theme, view, width, now, rows)
  const spinnerGlyph = theme.fg('accent', SPINNER[frame % SPINNER.length]!)
  return templates.map(template => renderTemplate(template, spinnerGlyph))
}

// Reuses compiled row templates across the 10 Hz spinner frames within a second so
// 9 out of 10 ticks only substitute the 1-cell spinner glyph on running rows.
export function createListRenderer(): {
  render(
    theme: Theme,
    view: WorkView | undefined,
    width: number,
    now: number,
    frame: number,
    second: number,
    preordered?: readonly OrderedRow[],
  ): string[]
  invalidate(): void
} {
  let cachedTheme: Theme | undefined
  let spinnerGlyphs: readonly string[] = []
  let cachedView: WorkView | undefined
  let cachedWidth = -1
  let cachedSecond = -2
  let templates: readonly RowTemplate[] | undefined
  let cachedFrame = -2
  let cachedLines: string[] | undefined

  return {
    invalidate(): void {
      cachedView = undefined
      cachedWidth = -1
      cachedSecond = -2
      templates = undefined
      cachedFrame = -2
      cachedLines = undefined
    },
    render(
      theme: Theme,
      view: WorkView | undefined,
      width: number,
      now: number,
      frame: number,
      second: number,
      preordered?: readonly OrderedRow[],
    ): string[] {
      if (
        cachedLines !== undefined &&
        cachedTheme === theme &&
        cachedView === view &&
        cachedWidth === width &&
        cachedSecond === second &&
        cachedFrame === frame
      ) {
        return cachedLines
      }
      if (theme !== cachedTheme || spinnerGlyphs.length === 0) {
        cachedTheme = theme
        spinnerGlyphs = Array.from(SPINNER, ch => theme.fg('accent', ch))
        templates = undefined
      }
      if (view === undefined || width <= 0) {
        cachedView = view
        cachedWidth = width
        cachedSecond = second
        cachedFrame = frame
        templates = undefined
        cachedLines = []
        return cachedLines
      }
      if (templates === undefined || cachedView !== view || cachedWidth !== width || cachedSecond !== second) {
        const rows = preordered ?? ordered(view.children)
        templates = compileTemplates(theme, view, width, now, rows)
        cachedView = view
        cachedWidth = width
        cachedSecond = second
      }
      const glyphStr = spinnerGlyphs[(frame < 0 ? 0 : frame) % SPINNER.length]!
      const lines = new Array<string>(templates.length)
      for (let i = 0; i < templates.length; i++) {
        lines[i] = renderTemplate(templates[i]!, glyphStr)
      }
      cachedFrame = frame
      cachedLines = lines
      return lines
    },
  }
}

export const animates = (view: WorkView | undefined): boolean =>
  view !== undefined && view.children.some(isActive)
