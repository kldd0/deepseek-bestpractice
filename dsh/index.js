import { createBridge } from './bridge.js'
import { createTranscriptStore } from './transcript.js'
import { installTools } from './tools.js'
import { installLifecycle } from './lifecycle.js'
import { installResources } from './resources.js'
import { installBoard } from './board.js'
import { createReviewDelivery } from './review-delivery.js'
import { persistedReviewReceiver } from './review-history.js'

export const name = 'deepseek-bestpractice'
export const inject = ['agents', 'tools', 'workingDirectory', 'subprocess', 'sandbox', 'sandboxPolicy', 'sessionQuery']

// No Config mirror. The Python core resolves the founder's settings afresh,
// including the main checkout when a session runs in a linked worktree.
export function apply(ctx) {
  const bridge = createBridge(ctx, createTranscriptStore(ctx))
  ctx.effect(() => () => bridge.dispose())
  const pendingPauseWrites = installTools(ctx, bridge)
  let confirm
  ctx.inject(['sessions', 'sessionPersistence'], scoped => {
    confirm = persistedReviewReceiver(scoped, bridge)
    scoped.effect(() => () => { confirm = undefined })
  })
  const review = createReviewDelivery(ctx, bridge, { onDelivered: (...args) => confirm?.(...args) })
  installLifecycle(ctx, bridge, pendingPauseWrites, review)
  installResources(ctx, bridge, review)
  ctx.inject(['connection'], scoped => installBoard(scoped, bridge))
}
