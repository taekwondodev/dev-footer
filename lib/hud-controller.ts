// HUD footer lifecycle: caches rendered HUD rows via scalar comparisons (zero allocations
// on cache hit), updates session stats incrementally, gates and coalesces background repo
// scans, and ignores stale cwd lookups. Specialized for dev on macOS + Rex.
import { homedir } from 'node:os'
import { basename } from 'node:path'
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import type { TUI } from '@earendil-works/pi-tui'
import { isObject } from './fields.ts'
import { CACHE_EXPIRING_MS, type CacheClock, createHudRenderer, type Place, sanitizePlace } from './hud.ts'
import { invalidateRepoMeta, type PullRequest, readPullRequest, readRepoFacts, type RepoFacts } from './repo.ts'
import { cacheRemaining, type SessionStats, SessionStatsTracker } from './stats.ts'

const PULL_REQUEST_TTL_MS = 60_000
const REPO_COALESCE_MS = 2_000
const MUTATING_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'bash', 'codemode', 'work', 'workspace'])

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

// Dev marks a conversation started outside Git with a `dev/mode` entry and never lets it
// write inside a checkout, so the HUD reads no repository facts for it.
const isNonGitSession = (ctx: ExtensionContext): boolean => {
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === 'custom' && entry.customType === 'dev/mode')
      return isObject(entry.data) && entry.data.mode === 'non-git'
  }
  return false
}

// A checkout is named by its folder; a non-Git folder under home by its path from `~`.
const folderLabel = (cwd: string, nonGit: boolean): string => {
  if (!nonGit) return basename(cwd)
  const home = homedir()
  if (cwd === home) return '~'
  return cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : basename(cwd)
}

export function createHudController(pi: ExtensionAPI, deps: HudDeps = DEFAULT_DEPS): HudController {
  let enabled = true
  let nonGit = false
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
  let statsSessionId: string | undefined
  let statsLeafId: string | null | undefined
  let statsProvider: string | undefined
  let statsModelId: string | undefined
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
    if (!enabled || nonGit) return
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

  const syncStats = (ctx: ExtensionContext): void => {
    const { sessionManager } = ctx
    const sessionId = sessionManager.getSessionId()
    const leafId = sessionManager.getLeafId()
    const provider = ctx.model?.provider
    const modelId = ctx.model?.id
    if (
      sessionId !== statsSessionId ||
      leafId !== statsLeafId ||
      provider !== statsProvider ||
      modelId !== statsModelId
    ) {
      statsSessionId = sessionId
      statsLeafId = leafId
      statsProvider = provider
      statsModelId = modelId
      const updated = statsTracker.update(sessionId, leafId, sessionManager.getEntries(), sessionManager.getBranch())
      stats = updated.stats
      statsVersion = updated.version
      contextUsage = ctx.getContextUsage()
    }
  }

  const installFooter = (ctx: ExtensionContext): void => {
    if (!enabled) {
      ctx.ui.setFooter(undefined)
      return
    }
    ctx.ui.setFooter((tui: TUI, _theme, footerData) => {
      let tick: NodeJS.Timeout | undefined
      let last: readonly string[] = []
      const renderer = createHudRenderer()
      let valid = false
      let cWidth = -1
      let cTheme: Theme | undefined
      let cCwd: string | undefined
      let cFolder = ''
      let cRepo: RepoFacts | undefined
      let cBranch: string | null = null
      let cPr: PullRequest | undefined
      let cSession: string | undefined
      let cModelId: string | undefined
      let cThinking: string | undefined
      let cHasContext = false
      let cContextPercent: number | null | undefined
      let cStatsVersion = -1
      let cClockTag = -2 // -2: uninit, -1: none, 0: cold, >0: seconds (sign encodes expiring)
      let cachedPlace: Place | undefined

      requestFooterRender = () => tui.requestRender()
      currentBranch = () => footerData.getGitBranch()
      const unsubscribe = footerData.onBranchChange(() => {
        if (active !== undefined && !nonGit) {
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
          valid = false
          renderer.invalidate()
        },
        dispose() {
          unsubscribe()
          if (tick !== undefined) clearTimeout(tick)
          tick = undefined
          requestFooterRender = undefined
          currentBranch = () => null
          valid = false
          cTheme = undefined
          renderer.invalidate()
        },
        render(width: number): readonly string[] {
          const currentCtx = active
          if (currentCtx === undefined) return last
          const { theme } = currentCtx.ui
          syncStats(currentCtx)
          const lastRequestAt = Math.max(stats.lastRequestAt ?? -Infinity, respondedAt ?? -Infinity)
          const remaining = cacheRemaining(Number.isFinite(lastRequestAt) ? lastRequestAt : undefined, Date.now())
          let clockTag: number
          if (remaining !== undefined && remaining > 0) {
            scheduleTick(remaining)
            const seconds = Math.ceil(remaining / 1000)
            clockTag = remaining < CACHE_EXPIRING_MS ? -seconds - 2 : seconds
          } else if (remaining !== undefined) {
            clockTag = 0
          } else {
            clockTag = -1
          }
          const cwd = currentCtx.sessionManager.getCwd()
          const branch = footerData.getGitBranch()
          const pr =
            pullRequest !== undefined && pullRequest.cwd === cwd && pullRequest.branch === branch
              ? pullRequest.value
              : undefined
          const session = currentCtx.sessionManager.getSessionName()
          const model = currentCtx.model
          const modelId = model?.id
          const thinking = model?.reasoning ? pi.getThinkingLevel() : undefined
          const hasContext = contextUsage !== undefined
          const contextPercent = contextUsage?.percent

          const placeUnchanged =
            cachedPlace !== undefined &&
            cwd === cCwd &&
            repo === cRepo &&
            branch === cBranch &&
            pr === cPr &&
            session === cSession &&
            modelId === cModelId &&
            thinking === cThinking

          if (
            valid &&
            placeUnchanged &&
            width === cWidth &&
            theme === cTheme &&
            hasContext === cHasContext &&
            contextPercent === cContextPercent &&
            statsVersion === cStatsVersion &&
            clockTag === cClockTag
          ) {
            return last
          }

          const clock: CacheClock =
            remaining !== undefined && remaining > 0
              ? { remainingMs: remaining }
              : remaining !== undefined
                ? 'cold'
                : undefined

          if (!placeUnchanged) {
            if (cwd !== cCwd) {
              cCwd = cwd
              cFolder = folderLabel(cwd, nonGit)
            }
            cRepo = repo
            cBranch = branch
            cPr = pr
            cSession = session
            cModelId = modelId
            cThinking = thinking
            cachedPlace = sanitizePlace({
              folder: cFolder,
              worktrees: repo.worktrees,
              ...(repo.url === undefined ? {} : { repoUrl: repo.url }),
              ...(branch === null ? {} : { branch }),
              ...(pr === undefined ? {} : { pullRequest: pr }),
              ...(repo.diff === undefined ? {} : { diff: repo.diff }),
              ...(session === undefined ? {} : { session }),
              ...(modelId === undefined ? {} : { model: modelId }),
              ...(thinking === undefined ? {} : { thinking }),
            })
          }

          last = renderer.render(
            theme,
            cachedPlace!,
            {
              ...(contextUsage === undefined ? {} : { context: { percent: contextUsage.percent } }),
              cost: stats.cost,
              ...(stats.cacheHit === undefined ? {} : { cacheHit: stats.cacheHit }),
              clock,
              runs: stats.runs,
            },
            width,
          )
          valid = true
          cWidth = width
          cTheme = theme
          cHasContext = hasContext
          cContextPercent = contextPercent
          cStatsVersion = statsVersion
          cClockTag = clockTag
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
      statsSessionId = undefined
      statsLeafId = undefined
      statsProvider = undefined
      statsModelId = undefined
      statsTracker.reset()
      contextUsage = undefined
      if (lastSessionCwd !== undefined && lastSessionCwd !== cwd) {
        repo = { worktrees: 0 }
        pullRequest = undefined
        lastScanAt = -Infinity
        lastScanCwd = undefined
      }
      lastSessionCwd = cwd
      nonGit = isNonGitSession(ctx)
      if (!nonGit) deps.invalidateRepoMeta(cwd)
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
