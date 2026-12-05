// Shared structural guards, status helpers, keybinding hint contract and path shortening
// reused across the subagent list and transcript renderers.
import { homedir } from 'node:os'
import type { Status } from './header.ts'

export type Fields = Record<string, unknown>

export const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

export const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

export const number = (value: unknown): number | undefined => (finite(value) ? value : undefined)

export const objects = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter(isObject) : [])

export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

export const STATUSES: ReadonlySet<string> = new Set<Status>(['running', 'waiting', 'completed', 'failed', 'cancelled', 'unknown'])

export const statusOf = (value: unknown): Status =>
  typeof value === 'string' && STATUSES.has(value) ? (value as Status) : 'unknown'

export const EXPAND = 'app.tools.expand' as const

export interface Hints {
  readonly keyText: (binding: typeof EXPAND) => string
}

const HOME = homedir()

export const shortPath = (path: string, cwd?: string, home = HOME): string => {
  if (cwd !== undefined && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1)
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}
