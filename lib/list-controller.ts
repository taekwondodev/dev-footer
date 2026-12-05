// Subagent list lifecycle: listens to `dev/work-view`, pre-orders children on update,
// caches rendered rows, and coalesces updates with the 100 ms spinner ticker while active.
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import type { TUI } from '@earendil-works/pi-tui'
import { SPINNER, SPINNER_INTERVAL_MS } from './header.ts'
import { animates, listRows, ordered, type OrderedRow } from './list.ts'
import { asWorkView, WORK_VIEW_EVENT, type WorkView } from './view.ts'

export const LIST_WIDGET = 'dev-footer/subagents'

interface ListRenderCache {
  readonly view: WorkView | undefined
  readonly width: number
  readonly theme: Theme
  readonly frame: number
  readonly second: number
  readonly lines: string[]
}

export interface ListController {
  start(ctx: ExtensionContext): void
  shutdown(): void
  requestRedraw(): boolean
}

export function createListController(pi: ExtensionAPI): ListController {
  let sessionId: string | undefined
  let view: WorkView | undefined
  let orderedRows: readonly OrderedRow[] = []
  let animating = false
  let requestListRender: (() => void) | undefined
  let ticker: NodeJS.Timeout | undefined
  let unsubscribeEvents: (() => void) | undefined

  const stopTicker = (): void => {
    if (ticker !== undefined) clearInterval(ticker)
    ticker = undefined
  }

  // The spinner and durations move only while a child is active.
  const syncTicker = (): void => {
    if (!animating || requestListRender === undefined) return stopTicker()
    if (ticker !== undefined) return
    ticker = setInterval(() => requestListRender?.(), SPINNER_INTERVAL_MS)
    ticker.unref()
  }

  const onWorkView = (payload: unknown): void => {
    const next = asWorkView(payload)
    if (next === undefined || next.sessionId !== sessionId) return
    const wasAnimating = animating
    const hadTicker = ticker !== undefined
    view = next
    orderedRows = ordered(next.children)
    animating = animates(next)
    syncTicker()
    // While the spinner ticker is already running and stays running, let the next
    // scheduled tick draw the updated view instead of firing an extra immediate render.
    if (!hadTicker || !wasAnimating || !animating) requestListRender?.()
  }

  const installList = (ctx: ExtensionContext): void => {
    ctx.ui.setWidget(
      LIST_WIDGET,
      (tui: TUI, theme) => {
        let cache: ListRenderCache | undefined
        requestListRender = () => tui.requestRender()
        syncTicker()
        return {
          invalidate() {
            cache = undefined
          },
          dispose() {
            stopTicker()
            requestListRender = undefined
            cache = undefined
          },
          render(width: number): string[] {
            const now = Date.now()
            const frame = animating ? Math.floor(now / SPINNER_INTERVAL_MS) % SPINNER.length : -1
            const second = animating ? Math.floor(now / 1000) : -1
            if (
              cache !== undefined &&
              cache.view === view &&
              cache.width === width &&
              cache.theme === theme &&
              cache.frame === frame &&
              cache.second === second
            ) {
              return cache.lines
            }
            const lines = listRows(theme, view, width, now, frame === -1 ? 0 : frame, orderedRows)
            cache = { view, width, theme, frame, second, lines }
            return lines
          },
        }
      },
      { placement: 'belowEditor' },
    )
  }

  return {
    start(ctx: ExtensionContext): void {
      const next = ctx.sessionManager.getSessionId()
      if (next !== sessionId) {
        view = undefined
        orderedRows = []
        animating = false
      }
      sessionId = next
      unsubscribeEvents?.()
      unsubscribeEvents = pi.events.on(WORK_VIEW_EVENT, onWorkView)
      installList(ctx)
    },
    shutdown(): void {
      stopTicker()
      unsubscribeEvents?.()
      unsubscribeEvents = undefined
      requestListRender = undefined
    },
    requestRedraw(): boolean {
      if (requestListRender === undefined) return false
      requestListRender()
      return true
    },
  }
}
