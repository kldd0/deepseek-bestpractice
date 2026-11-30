import { createBridge } from './bridge.js'
import { createTranscriptStore } from './transcript.js'
import { installTools } from './tools.js'
import { installLifecycle } from './lifecycle.js'
import { installResources } from './resources.js'
import { installBoard } from './board.js'

export const name = 'deepseek-bestpractice'
export const inject = ['agents', 'tools', 'workingDirectory', 'subprocess', 'sandbox', 'sandboxPolicy', 'sessionQuery']

// No Config mirror. The Python core resolves the founder's settings afresh,
// including the main checkout when a session runs in a linked worktree.
export function apply(ctx) {
  const bridge = createBridge(ctx, createTranscriptStore(ctx))
  ctx.effect(() => () => bridge.dispose())
  const pendingPauseWrites = installTools(ctx, bridge)
  installLifecycle(ctx, bridge, pendingPauseWrites)
  installResources(ctx, bridge)
  ctx.inject(['connection'], scoped => installBoard(scoped, bridge))
}
