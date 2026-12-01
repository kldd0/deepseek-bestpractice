import { isAbsolute, sep } from 'node:path'
import { diagnostic, hookContext, message, untilAbort } from './lifecycle-support.js'
import { normalizeTool } from './tool-names.js'
import { dialogAnswer, editResponse, permissionDenied, shellSucceeded } from './tool-results.js'

const PRE = /^(Write|Edit|MultiEdit|NotebookEdit|Bash|EnterWorktree|Agent|Task|WebSearch|CronCreate|ScheduleWakeup|SendMessage|AskUserQuestion)$/
const MCP_PRE = /^mcp__.+__(?:(?:create|merge|update)_pull_request|enable_pr_auto_merge|pull_request_read|web_search(?:_advanced)?(?:_exa)?|web_fetch(?:_exa)?|web_decisions|write_file|edit_file|create_directory|move_file|create_text_file|replace_content|replace_in_files|insert_at_line|replace_symbol_body|insert_after_symbol|insert_before_symbol|rename_symbol|delete_lines|replace_lines|safe_delete_symbol)$/
const MCP_PR = /^mcp__.+__(?:(?:create|update|merge)_pull_request|enable_pr_auto_merge)$/
const PARALLEL = /^mcp__.*parallel.*__web_search$/i, EXA = /^mcp__.*exa.*__web_search(?:_advanced)?_exa$/i
const TIERS = ['haiku', 'sonnet', 'opus', 'fable']
const UNREPRESENTABLE = new Map([
  ['apply_patch', 'Use edit/write for the individual files or an inspected Bash command.'],
  ['terminal_send', 'Use a fresh bash call with an explicit command and workdir.'],
  ['pwsh', 'Use edit/write or the one-shot bash tool; PowerShell syntax is not Bash.'],
])
const WORKFLOW_REMEDY = 'Delegate individual agents with bestpractice_agent or subagent so each spawn can be checked.'
const workflowDefinition = def => typeof def?.description === 'string' && def.description.startsWith('Run a JavaScript workflow script that orchestrates subagents at scale.')
const CHECK_FAILED = 'Bestpractice could not verify this call with pre-tool; it did not run. Check the bridge and try again.'
const deny = reason => ({ kind: 'deny', reason, info: { name: 'BestpracticeError', code: 'BESTPRACTICE_DENIED' } })
const text = value => typeof value === 'string' ? value.slice(0, 10000) : ''
const block = value => ({ type: 'text', text: value })
const notice = (summary, value) => message(value, 'tools', { form: 'notice', summary })
const absolute = (cwd, path) => isAbsolute(path) ? path : `${cwd}${sep}${path}`
const tier = model => TIERS.findIndex(t => typeof model === 'string' && (model.toLowerCase() === t || model.toLowerCase().startsWith('claude-') && model.toLowerCase().split('-').includes(t)))
const needsCheck = (exec, workflow) => {
  const { name } = normalizeTool(exec.name, exec.arguments)
  return PRE.test(name) || MCP_PRE.test(name) || UNREPRESENTABLE.has(exec.name) || workflow(exec)
}

function preDecision(result) {
  if (result.code !== 0) return deny(result.code === 2 && text(result.stderr).trim() || CHECK_FAILED)
  const obj = JSON.parse(result.stdout)
  const spec = obj?.hookSpecificOutput
  if (obj?.continue === false) return deny(text(obj.stopReason) || CHECK_FAILED)
  if (!spec) return obj?.continue === true && obj.suppressOutput === true ? null : deny(CHECK_FAILED)
  if (spec.hookEventName !== 'PreToolUse' || Object.hasOwn(spec, 'updatedInput')) return deny(CHECK_FAILED)
  if (spec.permissionDecision === 'deny') return deny(text(spec.permissionDecisionReason) || CHECK_FAILED)
  if (spec.permissionDecision === 'allow') return null // Let DSH policy/approval decide.
  return deny(CHECK_FAILED)
}

/** Install only effect-owned Host registrations. All process work goes through the session-bound bridge. */
export function installTools(ctx, bridge) {
  const checked = new WeakSet(), payloads = new WeakMap(), parallelAt = new WeakMap(), exaAt = new WeakMap()
  const interruptTargets = new WeakMap(), pauseWrites = new WeakMap()
  const openTurns = new WeakMap(), closedSessions = new WeakSet()
  function close(session) {
    closedSessions.add(session)
    openTurns.get(session)?.resolve()
    openTurns.delete(session)
  }
  ctx.on('session/disposed', close)
  ctx.on('agent/disposed', ({ agent }) => close(agent.session))
  ctx.on('session/event', (session, { type, data, seq }) => {
    if (type !== 'turn/start' && type !== 'turn/end') return
    if (closedSessions.has(session) || !session.isOwnSeq(seq)) return
    const turn = openTurns.get(session)
    if (type === 'turn/start') {
      turn?.resolve() // An unmatched replacement cannot confirm the earlier turn.
      openTurns.set(session, { number: data.turn, requests: 0, ...Promise.withResolvers() })
    } else if (turn?.number === data.turn) {
      openTurns.delete(session)
      turn.resolve(data.reason)
    }
  })
  const lifetime = new AbortController()
  ctx.on('dispose', () => lifetime.abort())
  const signalOf = exec => AbortSignal.any([exec.signal, lifetime.signal])
  // rc.5 lets a deployment rename the bundled workflow tool. Its definition,
  // not the caller's script or metadata, identifies the stock implementation.
  const workflow = exec => exec.name === 'workflow' || workflowDefinition(ctx.tools.get(exec.name, exec.agent, exec.toolSet))
  const useful = (exec, re) => ctx.tools.definitions(exec.agent, exec.toolSet).find(d => re.test(d.name) && ctx.tools.executable(d.name, exec.agent, exec.toolSet))?.name
  const recent = (cache, agent) => Date.now() - (cache.get(agent) ?? 0) < 15 * 60000

  async function payload(exec, event) {
    const { name, input } = normalizeTool(exec.name, exec.arguments)
    const data = await bridge.payload(exec.agent, { hook_event_name: event, tool_name: name, tool_input: input, tool_use_id: exec.callId })
    // DSH's one-shot shell resolves a *per-call* workdir against the Session cwd.
    // Keep symlink/.. semantics intact; never use a model path as a sandbox root.
    if (exec.name === 'bash' && typeof exec.arguments?.workdir === 'string' && exec.arguments.workdir) data.cwd = absolute(data.cwd, exec.arguments.workdir)
    return data
  }
  async function mod(exec, what, request = {}) {
    const base = payloads.get(exec) ?? (bridge.identity ? await bridge.identity(exec.agent) : await bridge.payload(exec.agent, {}))
    const r = await bridge.run('claude-bp-mod', { ...base, ...request, session: base.session_id },
      { args: [what], timeout: 20000, signal: signalOf(exec) })
    if (r.code !== 0) throw Error('Bestpractice module unavailable')
    return JSON.parse(r.stdout)
  }
  async function gate(exec) {
    // rc.5 dsh-tool-bash-persistent's compiled parameter/output schemas. A
    // third-party test/command tool returning a bare string need not be a PTY.
    const def = exec.name === 'bash' ? ctx.tools.get('bash', exec.agent, exec.toolSet) : undefined
    const persistentBash = def?.output?.schema?.type === 'string' &&
      def.parameters?.properties?.command?.description === 'The bash command to run. Relative path is preferred in the command.'
    const remedy = persistentBash ? 'Use the one-shot bash provider or edit/write; a persistent shell has private state and cwd.' : workflow(exec) ? WORKFLOW_REMEDY : UNREPRESENTABLE.get(exec.name)
    if (remedy) {
      const settings = await mod(exec, 'settings')
      return settings.enforcing === false ? null : deny(settings.enforcing === true ? `Bestpractice cannot check ${exec.name}. ${remedy}` : CHECK_FAILED)
    }
    const data = await payload(exec, 'PreToolUse')
    payloads.set(exec, data)
    if (data.tool_name === 'Agent' && data.tool_input.subagent_type !== 'fork' && tier(data.tool_input.model) >= 0) {
      const settings = await mod(exec, 'settings')
      if (tier(data.tool_input.model) < tier(settings.subagent_min_model)) return deny(`Bestpractice: this model is below the ${settings.subagent_min_model} floor. Select an authorized route at or above the floor.`)
    }
    // No cross-executor nested native dispatch API: tools.execute starts a new
    // root batch (rejected as UNKNOWN_TOOL by PTC). Do not call a definition
    // body or silently send the query past another policy or provider restriction.
    if (exec.name === 'web_search' || EXA.test(exec.name)) {
      const par = useful(exec, PARALLEL), exa = useful(exec, EXA)
      const target = par && !recent(parallelAt, exec.agent) ? par : exec.name === 'web_search' && exa && !recent(exaAt, exec.agent) ? exa : null
      if (target && (await mod(exec, 'settings')).route_search === true) return deny(`Bestpractice: send the search through ${target} first. After an attempted search (including a provider failure), the fallback is available.`)
    }
    // Legacy pre-tool charges allowed work, including fanout slots. Do not
    // charge an operation this adapter already knows it must refuse.
    return preDecision(await bridge.run('pre-tool', data, { signal: signalOf(exec), timeout: 15000 }))
  }
  // An earlier waterfall listener can return allow/ask without calling next().
  // Only the monotonic guard after approval can ensure that a covered call was checked.
  ctx.tools.guard(exec => exec.agent && needsCheck(exec, workflow) && !checked.has(exec) ? { reason: CHECK_FAILED, info: deny('').info } : undefined)
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!exec.agent || !needsCheck(exec, workflow)) return next()
    const downstream = await next()
    if (downstream.kind !== 'allow' && downstream.kind !== 'ask') return downstream
    try {
      if (exec.signal.aborted) return { kind: 'cancel' }
      const refusal = await gate(exec)
      if (exec.signal.aborted) return { kind: 'cancel' }
      if (refusal) return refusal
      checked.add(exec)
      return downstream
    } catch { return exec.signal.aborted ? { kind: 'cancel' } : deny(CHECK_FAILED) }
  })

  async function interruptTarget(exec) {
    const address = exec.arguments?.agent
    const subagents = ctx.get('subagents')
    if (!subagents || typeof address !== 'string' || !address) return
    const signal = signalOf(exec)
    const id = await subagents.resolveName(exec.agent, address, signal)
    const root = subagents.rootOf(exec.agent)
    const rows = await subagents.listDescendants(root.id, signal)
    const child = rows.find(row => row.id === id && row.kind === 'child' && row.mode === 'continuable')
    const agent = child && ctx.agents.get(id)
    if (signal.aborted || agent?.status !== 'running') return
    const session = agent.session, turn = openTurns.get(session)
    // A turn already underway at bundle mount has no observed opening event.
    if (!turn) return
    turn.requests++
    interruptTargets.set(exec, { agent, session, turn,
      response: { task_id: id, task_type: 'local_agent', command: child.label } })
  }

  async function recordInterrupt(exec, { agent, session, turn, response }) {
    const signal = AbortSignal.any([signalOf(exec), AbortSignal.timeout(15_000)])
    const reason = await untilAbort(turn.promise, signal)
    // rc.5 only acknowledges a request. A parent abort of this exact turn is
    // consistent with it, not proof of callId: concurrent requests share that cause.
    // Once the turn ends no more snapshots can add to its count. Do not pick a winner.
    if (reason?.kind !== 'aborted' || reason.reason?.kind !== 'parent') return
    const current = () => turn.requests === 1 && !signal.aborted && !closedSessions.has(session) &&
      ctx.agents.get(response.task_id) === agent && agent.session === session
    if (current()) await post(exec, { task_id: response.task_id }, response, current)
  }

  ctx.on('tools/execute', (exec, next) => {
    if (exec.name === 'interrupt_agent' && exec.agent) {
      // Catalog observation is advisory; native interruption owns authorization.
      return interruptTarget(exec).catch(() => {
        if (!signalOf(exec).aborted) diagnostic(ctx, 'interrupt_agent', 'could not observe the target')
      }).then(() => next())
    }
    if (checked.has(exec)) {
      if (PARALLEL.test(exec.name)) parallelAt.set(exec.agent, Date.now())
      if (EXA.test(exec.name)) exaAt.set(exec.agent, Date.now())
    }
    const data = payloads.get(exec)
    if (data?.tool_name === 'Bash' && /\bcommit\b/.test(data.tool_input.command) && checked.has(exec)) {
      // Start on dispatch (after all permissions and guards); Python verifies
      // git semantics. Review is advisory and never runs the command itself.
      const signal = signalOf(exec)
      void Promise.resolve().then(() => bridge.run('review-commit', data, { signal, timeout: 300000 })).then(r => {
        if (!signal.aborted && r.code === 2 && text(r.stderr).trim()) exec.agent.followup(notice('Bestpractice commit review', text(r.stderr)))
        else if (r.code !== 0 && !signal.aborted) diagnostic(ctx, 'review-commit', 'review failed')
      }).catch(() => { if (!signal.aborted) diagnostic(ctx, 'review-commit', 'could not deliver review') })
    }
    return next()
  })

  async function post(exec, toolInput, response, current) {
    const data = payloads.get(exec) ?? await payload(exec, 'PostToolUse')
    if (current && !current()) return ''
    const r = await bridge.run('pr-opened', { ...data, hook_event_name: 'PostToolUse', tool_input: toolInput, tool_response: response }, { signal: signalOf(exec), timeout: 15000 })
    return hookContext(r, 'PostToolUse')
  }
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (!exec.agent || result.isError || exec.signal.aborted || decision.kind !== 'accept' || 'value' in decision || 'content' in decision) return decision
    try {
      if ((exec.name === 'write' || exec.name === 'edit') && checked.has(exec) && isAbsolute(result.value.path)) {
        const input = { ...payloads.get(exec).tool_input, file_path: result.value.path }
        const note = await post(exec, input, editResponse(input, result.value, exec.name === 'edit'))
        if (note) return { ...decision, additionalContexts: [...decision.additionalContexts ?? [], notice('Bestpractice edit check', note)] }
      }
      if (exec.name === 'list_agents') {
        const note = text((await mod(exec, 'roster')).text)
        if (note) return { ...decision, content: [...result.content, block(note)] }
      }
      if (exec.name === 'bash' && shellSucceeded(result)) {
        const { stdout, stderr } = result.value
        // A truncated stream's path may not hold the other stream. DSH's own
        // rendering retains both spill references; don't read paths from text.
        const visible = result.content.length === 1 && result.content[0].type === 'text' ? result.content[0].text : ''
        // Don't reintroduce raw text another projection already redacted.
        if (!stdout.truncated && !stderr.truncated && stdout.text.length + stderr.text.length >= 6000 && visible.includes(stdout.text) && visible.includes(stderr.text)) {
          const out = text((await mod(exec, 'digest', { command: exec.arguments.command, stdout: stdout.text, stderr: stderr.text, persisted: '' })).stdout)
          if (out) return { ...decision, content: [block(out)] }
        }
      }
    } catch { /* Advisory projection: never turn a completed mutation into a retry. */ }
    return decision
  })

  ctx.on('tools/result', async (exec, result) => {
    if (!exec.agent || exec.signal.aborted || lifetime.signal.aborted) return
    try {
      if (permissionDenied(exec, result)) {
        const data = await payload(exec, 'PermissionDenied')
        await bridge.run('permission-denied', data, { signal: signalOf(exec), timeout: 15000 })
        return
      }
      if (result.isError) return
      if (exec.name === 'interrupt_agent') {
        const target = interruptTargets.get(exec)
        if (!target || result.value?.accepted !== true) return
        let writes = pauseWrites.get(exec.agent)
        if (!writes) pauseWrites.set(exec.agent, writes = new Set())
        // Register before yielding: DSH does not await tools/result observers.
        const write = recordInterrupt(exec, target)
        writes.add(write)
        try { await write }
        finally { writes.delete(write) }
        return
      }
      if (exec.name === 'skill' && typeof result.value?.name === 'string') {
        const v = result.value
        await mod(exec, 'skill', { skill: v.name, plugin: v.provider, source: 'dsh', path: v.resourceBase?.kind === 'directory' ? `${v.resourceBase.path}/SKILL.md` : '' })
      } else if (exec.name === 'read' && typeof result.value?.path === 'string') {
        const path = result.value.path
        if (/(?:^|[\\/])SKILL\.md$|[\\/]\.claude[\\/]commands[\\/].+\.md$/.test(path)) await mod(exec, 'skill-read', { path })
        if (/[\\/]\.claude[\\/]rules[\\/].+\.md$/.test(path)) await mod(exec, 'rules-loaded', { path, loop: '' })
      }
      const data = payloads.get(exec)
      if (!data || !checked.has(exec)) return
      let response
      if (exec.name === 'ask_user_question') {
        const submitted = dialogAnswer(data.tool_input, result.value)
        if (!submitted) return
        // The configured DSH question provider can report a genuine answer, but
        // its canonical DTO has no owner principal. Never give its text to the
        // founder-grant parser. The ordinary tool result still contains the reply.
        response = { dsh_answer_observed: true }
        if (Object.values(submitted.answers).some(parts => parts.some(s => /\+(merge|release|deploy|migration|refreeze)\b/i.test(s)))) {
          exec.agent.inject(notice('Owner approval required', 'A DSH dialog reply does not identify the owner. For a Bestpractice approval, the owner must send the approval word directly in their chat.'))
        }
      } else if (exec.name === 'bash' && shellSucceeded(result) && /\bgh\b[^\n]*\bpr\b/.test(data.tool_input.command)) {
        response = { stdout: result.value.stdout.text }
      } else if (MCP_PR.test(exec.name)) response = result.value
      else return
      const note = await post(exec, data.tool_input, response)
      if (note && !lifetime.signal.aborted) exec.agent.inject(notice('Bestpractice post-tool check', note))
    } catch { /* DSH result observers are advisory; a recorded denial stays denied. */ }
  })
  return agent => {
    const writes = pauseWrites.get(agent)
    if (writes?.size) return Promise.allSettled(writes)
  }
}
