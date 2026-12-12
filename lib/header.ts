// Shared by the subagent list and the transcript rows: titles, task text, glyphs and
// compact numbers, so both surfaces name a child the same way.
import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'

export type Status = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'unknown'

export const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
export const SPINNER_INTERVAL_MS = 100

export interface Role {
  readonly skill?: string
  readonly coordinator?: boolean
  readonly access?: string
}

// Child, command and session text is untrusted: its control characters, which could drive
// the terminal (OSC 52 clipboard writes, titles, cursor moves), become spaces. Newlines and
// tabs stay. Renderers apply it where payloads enter, so drawing code sees clean text.
// Unicode General_Category Cc is exactly U+0000..U+001F and U+007F..U+009F.
const PLAIN_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]+/g
const ONELINE_CONTROL = /[\x00-\x1f\x7f-\x9f]+/g

export const plain = (value: string): string => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)) {
      return value.replace(PLAIN_CONTROL, ' ')
    }
  }
  return value
}

// For fields drawn on one row: newlines and tabs become spaces too.
export const oneLine = (value: string): string => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return value.replace(ONELINE_CONTROL, ' ')
    }
  }
  return value
}

// Fast display width for unstyled single-line text: pure printable ASCII avoids pi-tui's
// escape/grapheme scan; anything non-ASCII delegates to visibleWidth().
export const plainWidth = (value: string): number => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) return visibleWidth(value)
  }
  return value.length
}

// An error or a reason reads `<what failed>: <why>[: detail]; <what to do>`. The row it
// belongs to already names what failed, so collapsed rows show the why: the text after the
// first `: ` of its first sentence, up to that sentence's end. Text without a `: ` keeps its
// first sentence. ctrl+o shows the whole text.
export const cause = (value: string): string => {
  const whole = oneLine(value).trim()
  const end = whole.search(/[.;](?=\s|$)/)
  const sentence = end === -1 ? whole : whole.slice(0, end)
  const colon = sentence.indexOf(': ')
  const why = (colon === -1 ? sentence : sentence.slice(colon + 2)).trim()
  return why === '' ? whole : why
}

// The transcript panel's background. A cut row ends its styles with a full reset, which would
// also drop the background for the rest of the row; the panel opens it again after each reset.
const RESET = '\x1b[0m'
export const panel =
  (theme: Theme) =>
  (line: string): string =>
    theme.bg('customMessageBg', line.replaceAll(RESET, RESET + theme.getBgAnsi('customMessageBg')))

// A tool block's background follows its state, as Pi paints it. A row cut inside the block ends
// with the same full reset, so the block's background opens again after each one.
export const toolBackdrop = (theme: Theme, state: { readonly isPartial: boolean; readonly isError: boolean }) => {
  const open = theme.getBgAnsi(state.isPartial ? 'toolPendingBg' : state.isError ? 'toolErrorBg' : 'toolSuccessBg')
  return (line: string): string => line.replaceAll(RESET, RESET + open)
}

// A header with its hint at the right edge; the header is cut before the hint. Without a hint
// the header is left whole, for the caller to wrap.
export function hinted(left: string, hint: string, width: number): string {
  if (hint === '') return left
  const summary = truncateToWidth(left, Math.max(1, width - visibleWidth(hint) - 3), '…')
  return truncateToWidth(summary + ' '.repeat(Math.max(3, width - visibleWidth(summary) - visibleWidth(hint))) + hint, width, '…')
}

const setOwn = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

// Copy-on-write recursive sanitizer: returns the input reference untouched when no nested
// key or string contains control characters.
export const plainDeep = (value: unknown, clean: (value: string) => string = plain): unknown => {
  if (typeof value === 'string') return clean(value)
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      const cleaned = plainDeep(item, clean)
      if (copy !== undefined) {
        copy[i] = cleaned
      } else if (cleaned !== item) {
        copy = value.slice(0, i)
        copy.push(cleaned)
      }
    }
    return copy ?? value
  }
  if (typeof value !== 'object' || value === null) return value
  const record = value as Record<string, unknown>
  let copy: Record<string, unknown> | undefined
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue
    const item = record[key]
    const cleanedKey = clean(key)
    const cleanedItem = plainDeep(item, clean)
    if (copy !== undefined) {
      setOwn(copy, cleanedKey, cleanedItem)
    } else if (cleanedKey !== key || cleanedItem !== item) {
      copy = {}
      for (const prev in record) {
        if (!Object.hasOwn(record, prev)) continue
        if (prev === key) break
        setOwn(copy, prev, record[prev])
      }
      setOwn(copy, cleanedKey, cleanedItem)
    }
  }
  return copy ?? value
}

export const title = (role: Role): string =>
  role.skill ?? (role.coordinator === true ? 'coordinator' : role.access === 'write' ? 'writer' : 'reader')

export const taskText = (taskId: string): string => taskId.replaceAll('-', ' ')

export const shortModel = (model: string): string => model.slice(model.indexOf('/') + 1).replace(/^claude-/, '')

const GLYPH: Record<Status, readonly [string, ThemeColor]> = {
  running: ['⠹', 'accent'],
  waiting: ['◌', 'dim'],
  completed: ['✓', 'success'],
  failed: ['✗', 'error'],
  cancelled: ['⊘', 'dim'],
  unknown: ['?', 'dim'],
}

export const glyph = (theme: Theme, status: Status, frame = 1): string => {
  const [mark, color] = GLYPH[status]
  return theme.fg(color, status === 'running' ? SPINNER[frame % SPINNER.length]! : mark)
}

export const duration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = String(seconds % 60).padStart(2, '0')
  return hours > 0 ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${minutes}m ${rest}s`
}

// The transcript's duration: no fixed width to keep, so no leading zero unit.
export const shortDuration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? `${seconds}s` : duration(ms)
}

export const tokens = (count: number): string => {
  if (count >= 1e6) return `${(count / 1e6).toFixed(2)}M`
  if (count >= 1e3) return `${(count / 1e3).toFixed(1)}k`
  return `${count}`
}

export const contextColor = (percent: number): ThemeColor | undefined =>
  percent >= 85 ? 'error' : percent >= 60 ? 'warning' : undefined

export const STATUS_WORDS: Record<Status, string> = {
  running: 'running',
  waiting: 'waiting',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  unknown: 'unknown',
}

export const STATUS_ORDER: Record<Status, number> = {
  running: 0,
  waiting: 1,
  failed: 2,
  cancelled: 3,
  unknown: 4,
  completed: 5,
}

// A child's name in the transcript: `<title>  <task>`.
export const childHeader = (theme: Theme, role: Role, taskId: string): string =>
  `${theme.bold(theme.fg('accent', title(role)))}  ${theme.fg('text', taskText(taskId))}`

// The thinking level in the color Pi uses for the editor border, as in the HUD.
export const effortText = (theme: Theme, effort: string): string =>
  theme.getThinkingBorderColor(effort as Parameters<Theme['getThinkingBorderColor']>[0])(effort)
