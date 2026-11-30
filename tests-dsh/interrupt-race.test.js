import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

async function check(overlap) {
  const assert = require('node:assert/strict')
  const { randomUUID } = require('node:crypto')
  const { createRequire } = require('node:module')
  const { join } = require('node:path')
  const req = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Context } = req('@deepseek-ai/cordis')
  const { installTools } = require('./dsh/tools.js')
  const ctx = new Context()
  const signal = AbortSignal.timeout(10_000)
  const childId = randomUUID()
  const callIds = Array.from({ length: overlap ? 2 : 1 }, () => randomUUID())
  const name = 'reviewer'
  const entered = Promise.withResolvers(), finishTurn = Promise.withResolvers()
  const atNativeBoundary = new Map(callIds.map(id => [id, Promise.withResolvers()]))
  const allowNative = Promise.withResolvers()
  const calls = [], starts = [], ends = []
  let parentHandle, activation
  try {
    for (const name of ['system-prompt', 'tools', 'tool-executor-native', 'session', 'session-projection',
      'llm', 'agent', 'agent-loop', 'fs-local', 'working-directory', 'session-query', 'subagent',
      'subagent-spawn-in-process', 'tool-subagent-control']) {
      const mod = req(`@deepseek-ai/dsh-${name}`)
      await ctx.plugin(mod.default ?? mod, name === 'agent-loop' ? { agents: [] } : {})
    }
    let pendingWrites
    await ctx.plugin({ inject: ['tools', 'agents'], apply(c) {
      pendingWrites = installTools(c, {
        async payload(agent, extra) { return { ...extra, cwd: process.cwd(), session_id: agent.id } },
        async run(script, payload) {
          calls.push({ script, payload })
          return { code: 0, stdout: '{"continue":true}' }
        },
      })
      // Downstream of the adapter's tools/execute listener: it already sampled the
      // target, but the installed interrupt_agent body has not been dispatched.
      c.on('tools/execute', async (exec, next) => {
        const barrier = atNativeBoundary.get(exec.callId)
        if (!barrier) return next()
        barrier.resolve()
        await allowNative.promise
        return next()
      })
    } })
    ctx.on('session/event', (session, event) => {
      if (session.id !== childId) return
      if (event.type === 'turn/start') starts.push(event.data.turn)
      if (event.type === 'turn/end') ends.push(event.data)
    })
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (agent.id !== childId) return next()
      entered.resolve(signal)
      await finishTurn.promise
      // With no offered messages, the real agent loop ends the turn as completed,
      // without a model request, an interruption, or a synthetic turn/end event.
      return { kind: 'enter', messages: [] }
    })
    parentHandle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() },
      agentOptions: { provider: 'offline', model: 'fixture' } })
    const parent = parentHandle.agent
    activation = await ctx.subagents.startActivation({ parent, childId, name, provider: 'spawn',
      label: 'Review release manifests', prompt: [{ type: 'text', text: 'Compare versions' }], delivery: 'caller', signal })
    const child = ctx.agents.get(childId)
    const turnSignal = await Promise.race([entered.promise, child.whenIdle().then(() => assert.fail('child settled before pre-step'))])

    // Separate batches can both enter tools/execute even when the native tool is
    // not concurrency-safe within a single batch.
    const dispatches = callIds.map(id => ctx.tools.execute({ agent: parent, signal, calls: [{ type: 'tool-call', id,
      name: 'interrupt_agent', arguments: JSON.stringify({ agent: name }) }] }))
    await Promise.all(callIds.map((id, i) => Promise.race([atNativeBoundary.get(id).promise,
      dispatches[i].then(() => assert.fail(`native interrupt ${id} bypassed the barrier`))])))
    assert.equal(child.status, 'running')
    assert.equal(starts.length, 1, 'all snapshots must belong to the same open turn')
    assert.deepEqual(ends, [])
    assert.equal(turnSignal.aborted, false)
    if (!overlap) {
      finishTurn.resolve()
      await child.whenIdle()
      assert.equal(child.status, 'idle')
      assert.deepEqual(ends, [{ turn: starts[0], reason: { kind: 'completed' } }],
        'the target finished before the native body was released')
    }

    allowNative.resolve()
    const batches = await Promise.all(dispatches)
    for (const [i, { results }] of batches.entries()) {
      assert.equal(results[0].callId, callIds[i])
      assert.equal(results[0].result.isError, false, JSON.stringify(results[0].result))
      assert.deepEqual(results[0].result.value, { accepted: true })
    }
    if (overlap) {
      // Both native calls returned while the child was still held in pre-step.
      assert.equal(turnSignal.aborted, true)
      assert.deepEqual(ends, [])
      finishTurn.resolve()
      await child.whenIdle()
    }
    await pendingWrites(parent)
    const reason = overlap ? { kind: 'aborted', reason: { kind: 'parent' } } : { kind: 'completed' }
    assert.deepEqual(ends, [{ turn: starts[0], reason }])
    const writes = calls.filter(({ script, payload }) => script === 'pr-opened' && payload.tool_name === 'TaskStop')
    assert.deepEqual(writes, [], overlap ? 'ambiguous parent abort must not be attributed to either callId' :
      'accepted:true for an already completed turn must not record a TaskStop')
  } finally {
    finishTurn.resolve()
    allowNative.resolve()
    try { await activation?.dispose() }
    finally {
      try { await parentHandle?.dispose() }
      finally { await ctx.fiber.dispose() }
    }
  }
}

for (const [overlap, title] of [
  [false, 'does not record TaskStop when the child completes after the running snapshot'],
  [true, 'does not attribute one parent abort to either overlapping interrupt'],
]) {
  test(`installed DSH ${title}`, { skip: !process.env.DSH_INSTALL_DIR || !process.env.DSH_NODE_EXECUTABLE }, () => {
    const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, ['-e', `(${check})(${overlap}).then(
      () => process.stdout.write('race verified\\n'),
      error => { process.stderr.write(require('node:util').inspect(error) + '\\n'); process.exitCode = 1 }
    )`], {
      cwd: new URL('../', import.meta.url), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 15_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /race verified/, result.stderr || 'kernel fixture did not complete')
  })
}
