import { SOURCE, diagnostic, message, textOf, untilAbort } from './lifecycle-support.js'

// Match Claude's continuation ceiling independently of Python's policy escalation.
// The round rides in the durable message: a cold resume does not reset it.
const MAX_WAKEUPS = 8
const SCRIPT = 'evidence-gate-after-the-turn'
function accepted(result) {
  if (result?.code !== 0) return false
  try { return JSON.parse(result.stdout)?.continue === true }
  catch { return false }
}
export function stopLifecycle(ctx, state, pendingPauseWrites) {
  const { agent, call } = state
  let turn, answer, pending, gate, round = 0
  function cancel() {
    gate?.abort()
    gate = undefined
    pending = undefined
  }
  return {
    cancel,
    event(event) {
      const data = event.data
      switch (event.type) {
        case 'turn/start': cancel(); turn = data.turn; answer = undefined; round = 0; break
        case 'working-directory/change': cancel(); break
        case 'agent/inbox/spliced':
          // Arrival while a suite is running ends its claim to the idle interval,
          // regardless of who sent the new work. The next turn must not wait an hour.
          if (data.inserted?.length) cancel()
          break
        case 'user/message':
          if (event.surfaceOp !== 'append') break
          if (data.source?.kind === SOURCE && data.source.hook === 'Stop' && Number.isSafeInteger(data.source.round)) {
            round = Math.max(0, Math.min(data.source.round, MAX_WAKEUPS))
          }
          break
        case 'assistant/message':
          if (turn === data.turn && event.surfaceOp === 'append' && !data.interrupted) answer = data.message
          break
        case 'turn/end':
          if (turn === data.turn && answer && data.reason.kind === 'completed') {
            pending = { last_assistant_message: textOf(answer, 32_000), stop_hook_active: round > 0 }
          }
          answer = undefined
          break
      }
    },
    // This is a post-turn check, not an hour-long serial turn-stopping hook.
    // Maintenance owns a real cancel signal (including explicit Stop and teardown).
    idle() {
      if (!pending || gate || state.life.signal.aborted) return
      const extra = pending
      pending = undefined
      if (agent.inbox.nextTurn.length || agent.inbox.nextStep.length) return
      const mine = gate = new AbortController()
      const nextRound = round + 1
      let task
      try {
        task = agent.runMaintenance(async signal => {
          const live = AbortSignal.any([signal, mine.signal, state.life.signal])
          const writes = pendingPauseWrites?.(agent)
          if (writes) await untilAbort(writes, live)
          if (live.aborted || mine !== gate) return
          // A continuable activation remains resident after its current turn stops.
          const background_tasks = [...state.children.values()]
            .filter(info => !info.local || ctx.agents.get(info.id)?.status !== 'idle')
            .map(info => ({ type: 'subagent', status: 'running', description: info.label || info.id,
              ...(info.local ? { id: info.id } : {}) }))
          const result = await call(SCRIPT, { hook_event_name: 'Stop', ...extra, background_tasks }, { timeout: 3_600_000, signal: live })
          if (live.aborted || mine !== gate) return
          let reason
          if (result?.code === 2 && result.stderr?.trim()) reason = result.stderr.trim().slice(0, 10_000)
          else if (!accepted(result)) {
            // One notice, NOT a pass and NOT a tight loop when the engine is missing.
            if (nextRound > 1) return
            reason = 'Best Practice could not run its evidence gate. This finish is unverified; report the failure rather than claiming verification.'
          }
          if (!reason) return
          if (nextRound > MAX_WAKEUPS) { diagnostic(ctx, 'Stop', 'continuation ceiling; finish unverified'); return }
          // Waking during maintenance latches the next turn; our own splice may
          // cancel `mine` but cannot undo the committed follow-up.
          agent.followup(message(reason, 'Stop', { round: nextRound }))
        })
      } catch { diagnostic(ctx, 'Stop', 'idle interval already occupied') }
      return Promise.resolve(task).catch(() => {
        if (!mine.signal.aborted) diagnostic(ctx, 'Stop', 'maintenance failed')
      }).finally(() => { if (gate === mine) gate = undefined })
    },
  }
}
