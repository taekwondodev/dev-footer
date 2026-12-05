// dev-footer: everything below the editor and the transcript rows for dev's background
// work. The subagent list is a below-editor widget fed by dev's `dev/work-view` event; the
// HUD replaces Pi's footer; the `work`, `read_url`, `dev/work-*` and workspace renderers read `details`.
//
// Pi renders on every frame, so render() does no I/O: the list draws the latest view,
// the HUD draws repository facts read in the background after mutating turns (one read at a
// time, gh at most once a minute per branch), and the renderers draw `details` and the
// cached session reads. Nothing runs while idle except the list's spinner while a child
// is active and the cache clock while it counts down.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { createHudController } from './lib/hud-controller.ts'
import { createListController, LIST_WIDGET } from './lib/list-controller.ts'
import { readUrlRenderers } from './lib/read-url-rows.ts'
import { inspectionRenderer, outcomeRenderer, quietRenderer, recoveryRenderer, workRenderers } from './lib/rows.ts'
import { onSessionRead } from './lib/session.ts'
import { handoffRenderer, receiptEntryRenderer, refusalEntryRenderer, workspaceMessageRenderer } from './lib/workspace-rows.ts'

export { LIST_WIDGET }

function registerTranscriptRenderers(pi: ExtensionAPI): void {
  pi.registerToolRenderer((toolName, next) => {
    if (toolName === 'work') return workRenderers()
    return toolName === 'read_url' ? readUrlRenderers() : next()
  })
  pi.registerMessageRenderer('dev/work-result', outcomeRenderer)
  pi.registerMessageRenderer('dev/work-quiet', quietRenderer)
  pi.registerMessageRenderer('dev/work-inspection', inspectionRenderer)
  pi.registerMessageRenderer('dev/work-recovery', recoveryRenderer)
  pi.registerMessageRenderer('dev/workspace', workspaceMessageRenderer)
  pi.registerMessageRenderer('dev/workspace-switch', handoffRenderer)
  pi.registerEntryRenderer('dev/workspace-receipt', receiptEntryRenderer)
  pi.registerEntryRenderer('dev/workspace-refusal', refusalEntryRenderer)
}

export default function (pi: ExtensionAPI): void {
  const hud = createHudController(pi)
  const list = createListController(pi)
  let unsubscribeSessionRead: (() => void) | undefined

  registerTranscriptRenderers(pi)

  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode !== 'tui') return
    unsubscribeSessionRead?.()
    unsubscribeSessionRead = onSessionRead(() => {
      if (!list.requestRedraw()) hud.requestRedraw()
    })
    list.start(ctx)
    hud.start(ctx)
  })
  pi.on('session_shutdown', () => {
    unsubscribeSessionRead?.()
    unsubscribeSessionRead = undefined
    list.shutdown()
    hud.shutdown()
  })
  pi.on('after_provider_response', () => {
    hud.onProviderResponse()
  })
  pi.on('turn_end', (event, ctx) => {
    hud.onTurnEnd(event, ctx)
  })
  pi.on('agent_end', (_event, ctx) => {
    hud.onAgentEnd(ctx)
  })

  pi.registerCommand('footer', {
    description: 'Toggle the HUD footer and Pi’s default footer',
    handler: async (_args, ctx) => {
      const enabled = hud.toggle(ctx)
      ctx.ui.notify(enabled ? 'HUD footer enabled' : 'Default footer restored', 'info')
    },
  })
}
