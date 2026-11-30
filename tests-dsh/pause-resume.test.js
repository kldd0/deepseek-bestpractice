import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

async function check() {
  const assert = require('node:assert/strict')
  const { execFileSync } = require('node:child_process')
  const { randomUUID } = require('node:crypto')
  const fs = require('node:fs')
  const path = require('node:path')
  const req = require('node:module').createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Context } = req('@deepseek-ai/cordis')
  const { installTools } = require('./dsh/tools.js')
  const hook = path.resolve('plugin/bin/pr-opened')
  const tmp = fs.realpathSync(require('node:os').tmpdir())
  const repo = fs.mkdtempSync(path.join(tmp, 'dsh-bp-pause-'))
  const ctx = new Context()
  const signal = AbortSignal.timeout(15_000)
  const calls = []
  const home = path.join(repo, 'home')
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
    CLAUDE_BESTPRACTICE_NO_SELF_UPDATE: '1', PYTHONDONTWRITEBYTECODE: '1', DSH_BESTPRACTICE: '1' }
  const options = { cwd: repo, env, encoding: 'utf8', timeout: 5000 }
  let handle, childRun
  try {
    fs.mkdirSync(home)
    execFileSync('git', ['init', '-q', '-b', 'main'], options)
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'fixture', '--allow-empty'], options)
    fs.mkdirSync(path.join(repo, '.claude/claude-bestpractice'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.claude/claude-bestpractice/config.json'), JSON.stringify({ enabled: true, manage_pull_requests: false }))
    for (const name of ['system-prompt', 'tools', 'tool-executor-native', 'session', 'session-projection',
      'llm', 'agent', 'agent-loop', 'fs-local', 'working-directory', 'session-query', 'subagent',
      'subagent-spawn-in-process', 'tool-subagent-control']) {
      const mod = req(`@deepseek-ai/dsh-${name}`)
      await ctx.plugin(mod.default ?? mod, name === 'agent-loop' ? { agents: [] } : {})
    }
    await ctx.plugin({ inject: ['tools', 'agents'], apply: c => installTools(c, {
      async payload(agent, extra) { return { ...extra, cwd: repo, session_id: agent.session.id } },
      async run(script, payload) {
        calls.push({ script, payload })
        return { code: 0, stdout: execFileSync(hook, [], { ...options, input: JSON.stringify(payload) }) }
      },
    }) })
    handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: repo }, agentOptions: { provider: 'offline', model: 'fixture' } })
    const parent = handle.agent
    const task = 'Compare the two release manifests'
    const name = 'reviewer'
    const childId = randomUUID()
    const entered = Promise.withResolvers()
    ctx.on('agent/error', ({ agent, error }) => { if (agent.id === childId) console.error(error) })
    ctx.on('agent/pre-step', (data, next) => {
      if (data.agent.id !== childId) return next()
      entered.resolve()
      return new Promise((_, reject) => {
        data.signal.addEventListener('abort', () => reject(data.signal.reason), { once: true })
      })
    })
    childRun = await ctx.subagents.startActivation({ provider: 'spawn', parent, childId, name,
      label: task, prompt: [{ type: 'text', text: 'Compare filenames and versions; report mismatches.' }], delivery: 'caller', signal })
    const child = ctx.agents.get(childId)
    await Promise.race([entered.promise, child.whenIdle().then(() => assert.fail('child settled before pre-step'))])
    assert.equal(child.status, 'running')
    async function interrupt(target) {
      const callId = randomUUID()
      const { results } = await ctx.tools.execute({ agent: parent, signal,
        calls: [{ type: 'tool-call', id: callId, name: 'interrupt_agent', arguments: JSON.stringify({ agent: target }) }] })
      assert.equal(results[0].callId, callId)
      return { callId, result: results[0].result }
    }
    // rc.5 can acknowledge a missing target without stopping anything.
    assert.deepEqual((await interrupt('unknown-agent')).result.value, { accepted: true })
    assert.equal((await interrupt('lead')).result.isError, true)
    assert.deepEqual(calls, [])

    const { callId, result } = await interrupt(name)
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.deepEqual(result.value, { accepted: true })
    await child.whenIdle()
    // tools/result observers do not delay the native dispatch result.
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [{ script: 'pr-opened', payload: {
      cwd: repo, session_id: parent.id, hook_event_name: 'PostToolUse', tool_name: 'TaskStop',
      tool_use_id: callId, tool_input: { task_id: childId },
      tool_response: { task_id: childId, task_type: 'local_agent', command: task },
    } }])
    const roster = JSON.parse(fs.readFileSync(path.join(repo, '.git/claude-bestpractice/stopped-agents', `${parent.id}.json`), 'utf8'))
    assert.deepEqual(Object.keys(roster), [childId])
    assert.equal(roster[childId].description, task)

    assert.deepEqual((await interrupt(childId)).result.value, { accepted: true })
    assert.equal(calls.length, 1, 'an idle child was not paused again')
  } finally {
    try {
      await childRun?.dispose()
      await handle?.dispose()
      await ctx.fiber.dispose()
    } finally {
      assert.equal(path.dirname(repo), tmp)
      assert.match(path.basename(repo), /^dsh-bp-pause-[A-Za-z0-9]+$/)
      fs.rmSync(repo, { recursive: true, force: true })
    }
  }
}

test('installed DSH interrupt records only a stopped resumable child in the Python pause roster', {
  skip: !process.env.DSH_INSTALL_DIR || !process.env.DSH_NODE_EXECUTABLE,
}, () => {
  const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, ['-e', `(${check})().then(() => console.log('pause verified'), e => { console.error(e); process.exitCode = 1 })`], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 25_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /pause verified/, result.stderr || 'kernel fixture did not complete')
})
