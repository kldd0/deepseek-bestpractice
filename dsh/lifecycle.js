import { humanPrompt } from './transcript.js'
import { SOURCE, diagnostic, hookContext, lifecycleCalls, message, textOf, unboundMerge, untilAbort, worktreeRecord } from './lifecycle-support.js'
import { stopLifecycle } from './lifecycle-stop.js'

// This adapter is the global Host listener. State belongs to exact live Session/Agent
// instances, not reusable IDs. No subscriptions to frames, no log scan on tool calls,
// no synthetic history replay on hot load. All registrations are owned by `ctx`.
export function installLifecycle(ctx, bridge, pendingPauseWrites, review) {
  const sessions = new Map()
  function enqueue(state, work) {
    // Preserve capture/compaction order. Do not spawn an unbounded number of
    // simultaneous Python processes for batched events. Saturation drops a hint
    // (or fails to record an approval), never invents an approval.
    if (state.queued >= 64) { diagnostic(ctx, 'lifecycle', 'session queue full'); return state.tail }
    state.queued++
    state.tail = state.tail.then(() => !state.life.signal.aborted && work())
      .catch(() => diagnostic(ctx, 'lifecycle', 'event handling failed'))
      .finally(() => { state.queued-- })
    return state.tail
  }
  function attach(agent, source) {
    if (sessions.has(agent.session)) return sessions.get(agent.session)
    const life = new AbortController()
    const child = agent.session.header.origin === 'subagent' || (agent.session.header.delegationDepth ?? 0) > 0
    const state = { agent, life, child, freshChild: child && source === 'startup',
      children: new Map(), lastSeq: agent.session.seq - 1,
      queued: 0, tail: Promise.resolve(), call: lifecycleCalls(ctx, bridge, agent, life.signal) }
    if (!child) state.stop = stopLifecycle(ctx, state, pendingPauseWrites)
    sessions.set(agent.session, state)
    return state
  }
  function sessionStart(state, source, signal) {
    const selection = state.agent.model.current()
    return state.call('session-start', { hook_event_name: 'SessionStart', source,
      ...(selection && { model: selection.model, effort: { level: selection.reasoningEffort ?? '' } }) }, { timeout: 30_000, signal })
      .then(result => {
        const text = hookContext(result, 'SessionStart')
        if (!text || signal?.aborted || state.life.signal.aborted) return
        // Resume after closing before the first request: don't stack boards
        // already parked in the durable inbox. Never replace another producer.
        const old = state.agent.inbox.nextStep.find(m => m.source?.kind === SOURCE && m.source.hook === 'SessionStart')
        if (old) {
          if (old.content[0]?.text !== text) state.agent.inbox.replace(old.id, message(text, 'SessionStart'))
        } else state.agent.inject(message(text, 'SessionStart'))
      })
  }
  function handshake(state, signal) {
    return state.call('claude-bp-mod', {}, { operation: 'rules-heard', timeout: 20_000, signal })
  }
  ctx.on('agent/created', async ({ agent, source, signal }) => {
    if (sessions.has(agent.session)) return
    const state = attach(agent, source)
    await enqueue(state, async () => {
      if (!state.child) await sessionStart(state, source === 'startup' && agent.session.header.isSeeded ? 'fork' : source, signal)
      await handshake(state, signal)
    })
  })
  // An already live session gets future events, not another startup block,
  // replayed founder words, or a second evaluation of a completed turn.
  for (const agent of ctx.agents.list()) { const state = attach(agent); enqueue(state, () => handshake(state)) }
  ctx.on('agent/disposed', ({ agent }) => {
    const state = sessions.get(agent.session)
    state?.life.abort(); state?.stop?.cancel()
    sessions.delete(agent.session)
  })
  function parent(info) { return sessions.get(ctx.agents.get(info.parentSessionId)?.session) }
  ctx.on('subagent/start', info => { parent(info)?.children.set(info.runId, info) })
  ctx.on('subagent/end', info => { parent(info)?.children.delete(info.runId) })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') { const state = sessions.get(agent.session); if (state?.stop) state.check = state.stop.idle() ?? state.check }
  })
  ctx.on('session/event', (session, event) => {
    const state = sessions.get(session)
    if (!state || !Number.isSafeInteger(event.seq) || event.seq <= state.lastSeq || event.seq < session.inheritedEventCount) return
    state.lastSeq = event.seq
    state.stop?.event(event)
    review?.event(state, event)
    const data = event.data
    if (event.type === 'agent/inbox/spliced' && !state.child) {
      // DSH queue edits retain the ORIGINAL source and id. The local source
      // check is just a cheap filter. Only the canonical first-own-insertion
      // projection (including historical and inherited receipts) can authorize.
      const msg = data.inserted.length === 1 && data.inserted[0]
      if (!msg || data.removedCount || data.outcome || !['next-turn', 'next-step'].includes(data.target)) return
      if (humanPrompt(session, msg) === null) return
      // A slow transcript read must not record a grant in another checkout.
      const expectedCwd = bridge.identity(state.agent).cwd
      enqueue(state, async () => {
        const receipt = await untilAbort(bridge.promptAt(state.agent, event.seq), state.life.signal)
        if (receipt?.id !== msg.id || typeof receipt.text !== 'string' || !receipt.text) return
        const result = await state.call('prompt-capture', { hook_event_name: 'UserPromptSubmit',
          prompt_id: receipt.id, prompt: receipt.text }, { timeout: 15_000, expectedCwd })
        if (unboundMerge(result) && !state.life.signal.aborted && sessions.get(session) === state &&
            bridge.identity(state.agent).cwd === expectedCwd) {
          diagnostic(ctx, 'prompt-capture', 'repo_unresolved')
          state.agent.inject(message('Подтверждение получено, но не записано: текущий каталог сессии не привязан к Git-репозиторию. Откройте нужный репозиторий в этой сессии, проверьте PR и подтвердите заново.', 'UserPromptSubmit'))
        }
      })
    } else if (event.type === 'subagent/catalog' && data.version === 3 && typeof data.label === 'string') {
      for (const [key, child] of state.children) {
        if (child.id === data.childId) state.children.set(key, { ...child, label: data.label.slice(0, 120) })
      }
    } else if (event.type === 'compaction/start') {
      const compact = state.compact = { id: data.compactionId }
      enqueue(state, async () => {
        const result = await state.call('checkpoint', { hook_event_name: 'PreCompact',
          trigger: data.turn === null ? 'manual' : 'auto' }, { timeout: 60_000 })
        // DSH has no listener for amending summarizer instructions. stdout is
        // NOT a human prompt, and must not be inserted as one after compaction.
        compact.written = result?.code === 0
      })
    } else if (event.type === 'compaction/end') {
      const compact = state.compact
      state.compact = undefined
      if (compact && compact.id === data.compactionId && !Object.hasOwn(data, 'error') && !state.child) {
        enqueue(state, () => compact.written && sessionStart(state, 'compact'))
      }
    } else if (event.type === 'plugin:worktree/created') {
      const record = worktreeRecord(event)
      // The experimental worktree service has already created and entered the
      // tree. Never provision, trust or remove it a second time on this record.
      if (record) enqueue(state, () => state.call('claude-bp-mod', record, { operation: 'worktree-observed',
        expectedCwd: record.path, timeout: 15_000 }))
    } else if (event.type === 'user/message' && event.surfaceOp === 'append' && data.source?.kind === 'skill-invocation') {
      // User `/skill-name` expansion is not a tool call. Count the committed
      // expansion, not the catalog, user text, or the model's separate skill tool.
      const name = data.source.name
      if (typeof name === 'string' && name.length && name.length <= 256) {
        enqueue(state, () => state.call('claude-bp-mod', { skill: name, source: 'dsh-slash' }, { operation: 'skill', timeout: 20_000 }))
      }
    } else if (event.type === 'user/message' && event.surfaceOp === 'append' && data.source?.kind === 'agent-instructions') {
      // Do not infer a load because an AGENTS.md mentions another rule's path.
      // Only producer-declared additions to the actually admitted instructions.
      for (const change of data.source.changes ?? []) {
        if ((change.action === 'set' || change.action === 'replace') && /(?:^|[\\/])\.claude[\\/]rules[\\/].+\.md$/i.test(change.path)) {
          enqueue(state, () => state.call('claude-bp-mod', { path: change.path, loop: '' }, { operation: 'rules-loaded', timeout: 20_000 }))
        }
      }
    }
  })
  ctx.on('agent/pre-step', async ({ agent, messages, signal, turn, step, modelSelection }, next) => {
    const state = sessions.get(agent.session)
    if (!state) return next()
    // A submitted prompt reaches Python before the first tool call. The
    // waterfall's own error/rejection is never caught and `next` runs once.
    if (state.queued) await untilAbort(state.tail, AbortSignal.any([signal, state.life.signal]))
    const decision = await next()
    if (!state.freshChild) return decision
    state.freshChild = false
    if (decision.kind !== 'enter' || signal.aborted || state.life.signal.aborted) return decision
    // In-process startActivation's initial task is `{kind:'user'}` WITHOUT
    // owner RPC attribution. It is a task-ranking input only, never a grant.
    const task = messages.find(msg => msg.role === 'user' && msg.source?.kind === 'user' && !msg.source.rpcId)
    const fork = agent.session.header.isSeeded
    // Only the preset recorded by the host is evidence of the role. Never infer it from task text or a child name.
    const role = agent.session.header.agentPreset === 'bp-independent-reviewer' ? 'bestpractice:independent-reviewer' : 'dsh-subagent'
    const extra = { hook_event_name: 'SubagentStart', agent_type: fork ? 'fork' : role,
      parent_session_id: agent.session.header.parentSession, ...(!fork && task && { prompt: textOf(task, 6_000) }) }
    const brief = hookContext(await state.call('subagent-brief', extra, { signal, timeout: 15_000 }), 'SubagentStart')
    const material = await review?.prepare(state, task, { signal, turn, step, modelSelection })
    if (signal.aborted || state.life.signal.aborted || (!brief && !material)) return decision
    return { ...decision, messages: [...decision.messages, ...(brief ? [message(brief, 'SubagentStart')] : []), ...(material ? [material] : [])] }
  })
  ctx.effect(() => async () => {
    const states = [...sessions.values()]
    sessions.clear()
    for (const state of states) { state.life.abort(); state.stop?.cancel() }
    await Promise.allSettled(states.flatMap(s => [s.tail, s.check]))
  })
}
