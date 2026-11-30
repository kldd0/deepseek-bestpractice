import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

async function check() {
  const assert = require('node:assert/strict')
  const { randomUUID } = require('node:crypto')
  const { createRequire } = require('node:module')
  const { join } = require('node:path')
  const req = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Context } = req('@deepseek-ai/cordis')
  const { installTools } = require('./dsh/tools.js')
  const ctx = new Context()
  const signal = AbortSignal.timeout(10_000)
  const childId = randomUUID(), callId = randomUUID()
  const name = 'reviewer'
  const entered = Promise.withResolvers(), finishTurn = Promise.withResolvers()
  const beforeNative = Promise.withResolvers(), allowNative = Promise.withResolvers()
  const calls = [], ends = []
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
        if (exec.callId !== callId) return next()
        beforeNative.resolve()
        await allowNative.promise
        return next()
      })
    } })
    ctx.on('session/event', (session, event) => {
      if (session.id === childId && event.type === 'turn/end') ends.push(event.data.reason.kind)
    })
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      if (agent.id !== childId) return next()
      entered.resolve()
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
    await Promise.race([entered.promise, child.whenIdle().then(() => assert.fail('child settled before pre-step'))])

    const dispatch = ctx.tools.execute({ agent: parent, signal, calls: [{ type: 'tool-call', id: callId,
      name: 'interrupt_agent', arguments: JSON.stringify({ agent: name }) }] })
    await Promise.race([beforeNative.promise, dispatch.then(() => assert.fail('native interrupt bypassed the barrier'))])
    assert.equal(child.status, 'running')
    assert.deepEqual(ends, [])
    finishTurn.resolve()
    await child.whenIdle()
    assert.equal(child.status, 'idle')
    assert.deepEqual(ends, ['completed'], 'the target finished before the native body was released')

    allowNative.resolve()
    const { results } = await dispatch
    assert.equal(results[0].callId, callId)
    assert.equal(results[0].result.isError, false, JSON.stringify(results[0].result))
    assert.deepEqual(results[0].result.value, { accepted: true })
    await pendingWrites(parent)
    assert.deepEqual(ends, ['completed'])
    assert.deepEqual(calls.filter(({ script, payload }) => script === 'pr-opened' && payload.tool_name === 'TaskStop'), [],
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

test('installed DSH does not record TaskStop when the child completes after the running snapshot', {
  skip: !process.env.DSH_INSTALL_DIR || !process.env.DSH_NODE_EXECUTABLE,
}, () => {
  const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, ['-e', `(${check})().then(() => console.log('race verified'), error => { console.error(error); process.exitCode = 1 })`], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 15_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /race verified/, result.stderr || 'kernel fixture did not complete')
})
