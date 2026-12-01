import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createBridge } from '../dsh/bridge.js'

// Deliberately different: executing inside the worktree does not give the
// hook permission to write there. Only the Session's policy can do that.
function fixture(mode = 'workspace-write') {
  const session = { id: 'session-a', header: { cwd: path.resolve('original checkout') } }
  const agent = { session }
  const worktree = path.resolve('linked checkout')
  const seen = []
  const ctx = {
    agents: { get: id => id === session.id ? agent : undefined },
    workingDirectory: { get: () => worktree },
    sandboxPolicy: { resolve: ({session: actual, ...rest}) => {
      assert.equal(actual, session); assert.deepEqual(rest, {})
      return { workspaceRoot: session.header.cwd, mode }
    } },
    sandbox: { async confine(argv, policy) {
      assert.equal(policy.workspaceRoot, session.header.cwd)
      return { argv: ['sandbox', ...argv] }
    } },
    subprocess: {
      resolveExecutable: async name => { assert.equal(name,'python3'); return '/bin/python3' },
      spawn(spec) {
        seen.push(spec)
        return { done: Promise.resolve({exitCode:0}), collected: {
          stdout: { readFrom: () => ({text:'{}',lossy:false}) }, stderr: { readFrom: () => ({text:'',lossy:false}) },
        } }
      },
    },
  }
  const transcripts = { pathFor: async () => '/private/transcript', dispose() {} }
  return { ctx, agent, worktree, seen, bridge: createBridge(ctx, transcripts) }
}

test('hook protocol uses the confined argv, current cwd, authoritative session and JSON stdin', async () => {
  const { bridge, agent, seen, worktree } = fixture()
  const data = await bridge.payload(agent, { prompt:'"; $(do-not-execute)\n+merge', session_id:'spoof' })
  assert.equal(data.session_id, agent.session.id)
  await bridge.run('prompt-capture', data)
  const [spec] = seen
  assert.equal(spec.argv[0], 'sandbox'); assert.match(spec.argv.at(-1), /[/\\]bin[/\\]prompt-capture$/)
  assert.equal(spec.cwd, worktree)
  assert.equal(spec.env.CLAUDE_PROJECT_DIR, agent.session.header.cwd)
  assert.equal(JSON.parse(spec.stdio.stdin.data).prompt, data.prompt)
  assert.equal(spec.env.PATH, undefined); assert.equal(spec.env.BESTPRACTICE_HOST, 'dsh')
  assert.equal(spec.env.CLAUDE_BESTPRACTICE_NO_HANDOVER, '1')
  await bridge.dispose()
})

test('failed confinement never starts a subprocess; only the effective full-access session may bypass the wrapper', async () => {
  for (const mode of ['read-only','workspace-write','danger-full-access']) {
    const { bridge, ctx, agent, seen } = fixture(mode)
    ctx.sandbox.confine = () => { throw new Error('unsupported sandbox') }
    const result = bridge.run('pre-tool', await bridge.payload(agent))
    if (mode === 'danger-full-access') { await result; assert.equal(seen[0].argv[0], '/bin/python3') }
    else { await assert.rejects(result, /unsupported sandbox/); assert.equal(seen.length, 0) }
    await bridge.dispose()
  }
})

test('unknown operations, truncated JSON and unbound sessions are errors, never successful decisions', async () => {
  const { bridge, agent, ctx } = fixture()
  const data = bridge.identity(agent)
  for (const [script,args] of [['../pre-tool',[]],['pre-tool',['--unsafe']],['claude-bp-mod',['unknown']]]) {
    await assert.rejects(bridge.run(script,data,{args}), /Unknown bestpractice/)
  }
  await assert.rejects(bridge.run('pre-tool',{cwd:data.cwd,session_id:'stranger'}),/Cannot bind/)
  ctx.subprocess.spawn = () => ({ done:Promise.resolve({exitCode:0}), collected: {
    stdout:{readFrom:()=>({lossy:true,text:'{}'})},stderr:{readFrom:()=>({text:''})},
  } })
  await assert.rejects(bridge.run('pre-tool',data), /Incomplete/)
  await bridge.dispose()
  await assert.rejects(bridge.run('pre-tool', data), {name:'AbortError'})
})
