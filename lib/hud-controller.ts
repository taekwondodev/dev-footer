// HUD footer lifecycle: caches rendered HUD rows by scalar key, updates session stats
// incrementally, gates and coalesces background repo scans, and ignores stale cwd lookups.
import { basename } from 'node:path'
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import { getCapabilities, type TUI } from '@earendil-works/pi-tui'
import { isObject } from './fields.ts'
import { CACHE_EXPIRING_MS, type CacheClock, hudRows, type Place, sanitizePlace } from './hud.ts'
import { invalidateRepoMeta, type PullRequest, readPullRequest, readRepoFacts, type RepoFacts } from './repo.ts'
import { cacheRemaining, type SessionStats, SessionStatsTracker } from './stats.ts'

const PULL_REQUEST_TTL_MS = 60_000
const REPO_COALESCE_MS = 2_000
const MUTATING_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'bash', 'powershell', 'codemode', 'work', 'workspace'])

const sameFacts = (a: RepoFacts, b: RepoFacts): boolean =>
  a.url === b.url &&
  a.defaultBranch === b.defaultBranch &&
  a.worktrees === b.worktrees &&
  a.diff?.added === b.diff?.added &&
  a.diff?.removed === b.diff?.removed

interface PullRequestLookup {
  readonly cwd: string
  readonly branch: string
  readonly checkedAt: number
  readonly value?: PullRequest
}

export interface HudDeps {
  readonly readRepoFacts: (cwd: string) => Promise<RepoFacts>
  readonly readPullRequest: (cwd: string, branch: string) => Promise<PullRequest | undefined>
  readonly invalidateRepoMeta: (cwd?: string) => void
}

const DEFAULT_DEPS: HudDeps = {
  readRepoFacts,
  readPullRequest,
  invalidateRepoMeta,
}

export interface HudController {
  start(ctx: ExtensionContext): void
  shutdown(): void
  onProviderResponse(): void
  onTurnEnd(event: unknown, ctx: ExtensionContext): void
  onAgentEnd(ctx: ExtensionContext): void
  toggle(ctx: ExtensionContext): boolean
  requestRedraw(): boolean
}

export function turnMutated(event: unknown): boolean {
  if (!isObject(event)) return false
  if (Array.isArray(event.toolResults)) {
    for (const result of event.toolResults) {
      if (isObject(result) && typeof result.toolName === 'string' && MUTATING_TOOLS.has(result.toolName)) return true
    }
  }
  if (isObject(event.message) && event.message.role === 'assistant' && Array.isArray(event.message.content)) {
    for (const part of event.message.content) {
      if (isObject(part) && part.type === 'toolCall' && typeof part.name === 'string' && MUTATING_TOOLS.has(part.name))
        return true
    }
  }
  return false
}

type RefreshReason = 'force' | 'mutation' | 'agent_end'

export function createHudController(pi: ExtensionAPI, deps: HudDeps = DEFAULT_DEPS): HudController {
  let enabled = true
  let active: ExtensionContext | undefined
  let lastSessionCwd: string | undefined
  let respondedAt: number | undefined
  let repo: RepoFacts = { worktrees: 0 }
  let reading = false
  let stale = false
  let lastScanAt = -Infinity
  let lastScanCwd: string | undefined
  let pullRequest: PullRequestLookup | undefined
  let lookingUp = false
  let currentBranch: () => string | null = () => null
  let requestFooterRender: (() => void) | undefined

  const statsTracker = new SessionStatsTracker()
  let statsKey = ''
  let stats: SessionStats = { cost: 0, runs: [] }
  let statsVersion = 0
  let contextUsage: ReturnType<ExtensionContext['getContextUsage']>

  // The default branch and detached heads have no pull request worth a network call.
  const refreshPullRequest = (cwd: string): void => {
    const branch = currentBranch()
    if (repo.url === undefined || branch === null || branch === 'detached' || branch === repo.defaultBranch) return
    const last = pullRequest
    if (lookingUp || (last?.cwd === cwd && last.branch === branch && Date.now() - last.checkedAt < PULL_REQUEST_TTL_MS))
      return
    lookingUp = true
    void deps
      .readPullRequest(cwd, branch)
      .then(value => {
        lookingUp = false
        if (!enabled || active === undefined) return
        const nowCwd = active.sessionManager.getCwd()
        if (nowCwd !== cwd) {
          refreshPullRequest(nowCwd)
          return
        }
        pullRequest = { cwd, branch, checkedAt: Date.now(), ...(value === undefined ? {} : { value }) }
        if (value?.number !== last?.value?.number || value?.state !== last?.value?.state || branch !== last?.branch)
          requestFooterRender?.()
        // A checkout during the lookup asks again for the new branch.
        if (currentBranch() !== branch) refreshPullRequest(nowCwd)
      })
      .catch(() => {
        lookingUp = false
      })
  }

  // One read at a time: a request during a read reruns it once afterwards with the current session.
  const refreshRepo = (ctx: ExtensionContext, reason: RefreshReason): void => {
    if (!enabled) return
    const cwd = ctx.sessionManager.getCwd()
    if (reason === 'agent_end') {
      if (reading) return
      if (lastScanCwd === cwd && Date.now() - lastScanAt < REPO_COALESCE_MS) return
    }
    if (reading) {
      stale = true
      return
    }
    reading = true
    lastScanAt = Date.now()
    lastScanCwd = cwd
    void deps
      .readRepoFacts(cwd)
      .then(facts => {
        reading = false
        if (!enabled || active === undefined) {
          stale = false
          return
        }
        const currentCwd = active.sessionManager.getCwd()
        if (currentCwd !== cwd) {
          if (stale) {
            stale = false
            refreshRepo(active, 'force')
          }
          return
        }
        if (stale) {
          stale = false
          refreshRepo(active, 'force')
          return
        }
        lastScanAt = Date.now()
        lastScanCwd = cwd
        if (!sameFacts(facts, repo)) {
          repo = facts
          requestFooterRender?.()
        }
        refreshPullRequest(cwd)
      })
      .catch(() => {
        reading = false
        if (stale && enabled && active !== undefined) {
          stale = false
          refreshRepo(active, 'force')
        } else {
          stale = false
        }
      })
  }

  const currentStats = (ctx: ExtensionContext): { readonly stats: SessionStats; readonly version: number } => {
    const { sessionManager } = ctx
    const sessionId = sessionManager.getSessionId()
    const leafId = sessionManager.getLeafId()
    const key = `${sessionId}\0${leafId}\0${ctx.model?.provider}/${ctx.model?.id}`
    if (key !== statsKey) {
      statsKey = key
      const updated = statsTracker.update(sessionId, leafId, sessionManager.getEntries(), sessionManager.getBranch())
      stats = updated.stats
      statsVersion = updated.version
      contextUsage = ctx.getContextUsage()
    }
    return { stats, version: statsVersion }
  }

  const installFooter = (ctx: ExtensionContext): void => {
    if (!enabled) {
      ctx.ui.setFooter(undefined)
      return
    }
    ctx.ui.setFooter((tui: TUI, _theme, footerData) => {
      let tick: NodeJS.Timeout | undefined
      let last: string[] = []
      let cachedKey: string | undefined
      let cachedTheme: Theme | undefined
      let cachedPlaceKey: string | undefined
      let cachedPlace: Place | undefined

      requestFooterRender = () => tui.requestRender()
      currentBranch = () => footerData.getGitBranch()
      const unsubscribe = footerData.onBranchChange(() => {
        if (active !== undefined) {
          deps.invalidateRepoMeta(active.sessionManager.getCwd())
          refreshRepo(active, 'force')
        }
        tui.requestRender()
      })
      const scheduleTick = (remainingMs: number): void => {
        if (tick !== undefined) return
        tick = setTimeout(() => {
          tick = undefined
          tui.requestRender()
        }, (remainingMs % 1000) + 1)
        tick.unref()
      }
      return {
        invalidate() {
          cachedKey = undefined
          cachedTheme = undefined
        },
        dispose() {
          unsubscribe()
          if (tick !== undefined) clearTimeout(tick)
          tick = undefined
          requestFooterRender = undefined
          currentBranch = () => null
          cachedKey = undefined
          cachedTheme = undefined
        },
        render(width: number): string[] {
          const currentCtx = active
          if (currentCtx === undefined) return last
          const { theme } = currentCtx.ui
          const { stats: current, version } = currentStats(currentCtx)
          const lastRequestAt = Math.max(current.lastRequestAt ?? -Infinity, respondedAt ?? -Infinity)
          const remaining = cacheRemaining(Number.isFinite(lastRequestAt) ? lastRequestAt : undefined, Date.now())
          let clock: CacheClock
          let clockKey: string
          if (remaining !== undefined && remaining > 0) {
            clock = { remainingMs: remaining }
            scheduleTick(remaining)
            clockKey = `${Math.ceil(remaining / 1000)}:${remaining < CACHE_EXPIRING_MS ? 'w' : 's'}`
          } else if (remaining !== undefined) {
            clock = 'cold'
            clockKey = 'cold'
          } else {
            clockKey = 'none'
          }
          const cwd = currentCtx.sessionManager.getCwd()
          const folder = basename(cwd)
          const branch = footerData.getGitBranch()
          const pr =
            pullRequest !== undefined && pullRequest.cwd === cwd && pullRequest.branch === branch
              ? pullRequest.value
              : undefined
          const session = currentCtx.sessionManager.getSessionName()
          const model = currentCtx.model
          const thinking = model?.reasoning ? pi.getThinkingLevel() : undefined
          const linked = getCapabilities().hyperlinks

          const placeKey = [
            folder,
            repo.url ?? '',
            branch ?? '',
            pr === undefined ? '' : `${pr.number}:${pr.state}:${pr.url}`,
            repo.diff === undefined ? '' : `${repo.diff.added}:${repo.diff.removed}`,
            repo.worktrees,
            session ?? '',
            model?.id ?? '',
            thinking ?? '',
          ].join('\0')

          const contextKey =
            contextUsage === undefined ? 'u' : contextUsage.percent === null ? 'n' : String(contextUsage.percent)
          const renderKey = `${width}\0${linked ? 1 : 0}\0${placeKey}\0${contextKey}\0${version}\0${clockKey}`

          if (renderKey === cachedKey && theme === cachedTheme) return last

          if (placeKey !== cachedPlaceKey || cachedPlace === undefined) {
            cachedPlaceKey = placeKey
            cachedPlace = sanitizePlace({
              folder,
              worktrees: repo.worktrees,
              ...(repo.url === undefined ? {} : { repoUrl: repo.url }),
              ...(branch === null ? {} : { branch }),
              ...(pr === undefined ? {} : { pullRequest: pr }),
              ...(repo.diff === undefined ? {} : { diff: repo.diff }),
              ...(session === undefined ? {} : { session }),
              ...(model === undefined ? {} : { model: model.id }),
              ...(thinking === undefined ? {} : { thinking }),
            })
          }

          last = hudRows(
            theme,
            cachedPlace,
            {
              ...(contextUsage === undefined ? {} : { context: { percent: contextUsage.percent } }),
              cost: current.cost,
              ...(current.cacheHit === undefined ? {} : { cacheHit: current.cacheHit }),
              clock,
              runs: current.runs,
            },
            width,
            linked,
            true,
          )
          cachedKey = renderKey
          cachedTheme = theme
          return last
        },
      }
    })
  }

  return {
    start(ctx: ExtensionContext): void {
      const cwd = ctx.sessionManager.getCwd()
      active = ctx
      respondedAt = undefined
      statsKey = ''
      statsTracker.reset()
      contextUsage = undefined
      if (lastSessionCwd !== undefined && lastSessionCwd !== cwd) {
        repo = { worktrees: 0 }
        pullRequest = undefined
        lastScanAt = -Infinity
        lastScanCwd = undefined
      }
      lastSessionCwd = cwd
      deps.invalidateRepoMeta(cwd)
      installFooter(ctx)
      refreshRepo(ctx, 'force')
    },
    // Pi invalidates ctx right after shutdown, but the TUI can still render before the
    // next session_start; the footer then repeats its last rows.
    shutdown(): void {
      active = undefined
      stale = false
    },
    onProviderResponse(): void {
      respondedAt = Date.now()
    },
    onTurnEnd(event: unknown, ctx: ExtensionContext): void {
      if (active !== undefined && turnMutated(event)) refreshRepo(ctx, 'mutation')
    },
    onAgentEnd(ctx: ExtensionContext): void {
      if (active !== undefined) refreshRepo(ctx, 'agent_end')
    },
    toggle(ctx: ExtensionContext): boolean {
      enabled = !enabled
      installFooter(ctx)
      refreshRepo(ctx, 'force')
      return enabled
    },
    requestRedraw(): boolean {
      if (requestFooterRender === undefined) return false
      requestFooterRender()
      return true
    },
  }
}
