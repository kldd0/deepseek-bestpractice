import test from 'node:test'
import assert from 'node:assert/strict'
import { installLifecycle } from '../dsh/lifecycle.js'

const ok = { code: 0, stdout: '{"continue":true}', stderr: '' }
const block = { code: 2, stderr: 'Tests failed', stdout: '' }
const wrap = hook => ({ ...ok, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: hook, additionalContext: hook + ' data' } }) })
const text = value => [{ type: 'text', text: value }]
const user = (id, content, source = { kind: 'user', rpcId: 'rpc-' + id }) => ({ role: 'user', id, content: text(content), source })
const turn = () => new Promise(resolve => setImmediate(resolve))
function fixture(run = async (script) => script === 'session-start' ? wrap('SessionStart') : script === 'subagent-brief' ? wrap('SubagentStart') : ok) {
  const handlers = new Map(), agents = new Map(), effects = [], calls = [], logs = []
  const ctx = { on: (key, cb) => handlers.set(key, cb), effect: fn => effects.push(fn()), logger: { warn: s => logs.push(s) },
    agents: { list: () => [...agents.values()], get: id => agents.get(id) } }
  const identity = a => ({ session_id: a.id, cwd: a.cwd })
  const receipts = new Map()
  const prove = (agent, msg) => receipts.set(agent.id + ':' + agent.session.seq, { id: msg.id, text: msg.content[0].text })
  installLifecycle(ctx, { identity, promptAt: async (agent, seq) => receipts.get(agent.id + ':' + seq) ?? null, payload: async (a, extra) => ({ ...identity(a), ...extra, transcript_path: '/cache/view' }),
    run: (script, payload, opts) => { calls.push({ script, payload, opts }); return run(script, payload, opts) } })
  const emit = (name, ...args) => handlers.get(name)?.(...args)
  const newAgent = (id = 'a', meta = {}, pending = []) => {
    const agent = { id, session: { id, header: { id, ...meta }, inheritedEventCount: 0, seq: 0 }, model: { current: () => ({ model: 'test' }) },
      cwd: '/repo', inbox: { nextStep: [], nextTurn: pending }, injections: [], wakes: [],
      inject(m) { this.injections.push(m) }, followup(m) { this.wakes.push(m) },
      runMaintenance(fn) { this.maintenance = new AbortController(); return fn(this.maintenance.signal) } }
    agents.set(id, agent); return agent
  }
  const start = async (a, source = 'startup') => emit('agent/created', { agent: a, source })
  const event = (a, type, data, fields = {}) => emit('session/event', a.session, { type, data, seq: a.session.seq++, ...fields })
  const splice = (a, msg, extra = {}) => event(a, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [msg], ...extra })
  const step = (a, messages = [], next = async () => ({ kind: 'enter', startsRequestSeries: true, messages })) => emit('agent/pre-step', { agent: a, messages, signal: new AbortController().signal }, next)
  const finish = (a, n, reason = 'completed', prior) => {
    event(a, 'turn/start', { turn: n })
    if (prior) event(a, 'user/message', prior, { surfaceOp: 'append' })
    event(a, 'assistant/message', { turn: n, message: { role: 'assistant', content: text('Result PR #17') } }, { surfaceOp: 'append' })
    event(a, 'turn/end', { turn: n, reason: { kind: reason } })
    emit('agent/status', { agent: a, status: 'idle' })
  }
  return { emit, newAgent, start, calls, event, splice, step, finish, logs, prove, dispose: () => Promise.all(effects.map(x => x())) }
}

test('one startup per exact live agent; unknown or queued context is never founder authority', async () => {
  const f = fixture(), a = f.newAgent('a', { isSeeded: true }, [user('old', 'past')])
  await f.start(a); await f.start(a)
  assert.equal(f.calls[0].payload.source, 'fork')
  assert.equal(a.injections.length, 1)
  assert.notEqual(a.injections[0].source.kind, 'user')
  const owner = user('1', 'task')
  for (const source of [{kind:'user'}, {kind:'user',rpcId:'other',principal:{}}, {kind:'schedule'}, {kind:'compaction'}, {kind:'goal'}, {kind:'agent-message'}, a.injections[0].source]) f.splice(a, user('bad'+source.kind, '+merge', source))
  f.splice(a, user('old', '+merge')) // inherited pending, re-steered after fork
  f.prove(a, owner); f.splice(a, owner)
  f.splice(a, user('1', '+merge'), { removedCount: 1, outcome: 'canceled' })
  f.splice(a, user('1', '+merge')) // edited value reinserted by queue->steer
  f.splice(a, user('new-id', '+merge', owner.source)) // duplicate client receipt
  f.event(a, 'user/message', user('rewritten', '+merge'), { surfaceOp: 'append' })
  let called = 0
  const result = await f.step(a, [], async () => { called++; return { kind: 'reject' } })
  assert.deepEqual(result, { kind: 'reject' }); assert.equal(called, 1)
  const captures = f.calls.filter(x => x.script === 'prompt-capture')
  assert.deepEqual(captures.map(x => [x.payload.prompt_id,x.payload.prompt]), [['1','task']]); assert.equal(captures[0].opts.timeout, 15000)
  assert.equal(f.calls.filter(x => x.script === 'session-start').length, 1)
  assert.equal(f.calls.some(x => x.script === 'setup'), false)
  await f.dispose()
})

test('unbound merge produces a plugin notice only in the same live session and directory', async () => {
  const marker = { code: 0, stdout: JSON.stringify({ approvalCapture: 'repo_unresolved', kind: 'merge' }) }
  for (const end of ['same', 'moved', 'disposed', 'wrong-result']) {
    let release
    const f = fixture(async s => s === 'prompt-capture' ? new Promise(done => { release = done }) : ok)
    const a = f.newAgent(), owner = user('capture', '+merge')
    await f.start(a); f.prove(a, owner); f.splice(a, owner); await turn()
    if (end === 'moved') a.cwd = '/other'
    if (end === 'disposed') f.emit('agent/disposed', { agent: a })
    release(end === 'wrong-result' ? { ...marker, code: 1 } : marker); await turn()
    assert.equal(a.injections.length, end === 'same' ? 1 : 0)
    if (end === 'same') {
      assert.equal(a.injections[0].source.kind, 'deepseek-bestpractice')
      assert.match(a.injections[0].content[0].text, /не записано/)
    }
    await f.dispose()
  }
})

test('child task gets ranked brief but no founder capture, no root Stop or duplicate brief', async () => {
  const f = fixture(), a = f.newAgent('b', { origin: 'subagent', parentSession: 'creator', delegationDepth: 1 })
  await f.start(a)
  const task = user('delegation','Inspect parser',{kind:'user'})
  f.splice(a, user('imposter','+merge'))
  const admitted = await f.step(a,[task]); assert.equal(admitted.startsRequestSeries,true)
  assert.deepEqual(admitted.messages[0], task); assert.equal(admitted.messages[1].source.hook,'SubagentStart')
  await f.step(a,[task]); f.finish(a,1); await turn()
  const brief = f.calls.filter(x => x.script === 'subagent-brief'); assert.equal(brief.length,1)
  assert.equal(brief[0].payload.session_id,'b'); assert.equal(brief[0].payload.parent_session_id,'creator'); assert.equal(brief[0].payload.prompt,'Inspect parser')
  assert.equal(f.calls.some(x => ['session-start','prompt-capture','evidence-gate-after-the-turn'].includes(x.script)), false)
  await f.dispose()
})

test('only a fresh child with the exact reviewer preset supplies the review hook type', async () => {
  for (const [preset, seeded, expected] of [
    ['bp-independent-reviewer', false, 'bestpractice:independent-reviewer'],
    ['bp-independent-reviewer', true, 'fork'], ['bp-planner', false, 'dsh-subagent'],
    [undefined, false, 'dsh-subagent'],
  ]) {
    const f = fixture(), child = f.newAgent('bp-independent-reviewer', {
      origin: 'subagent', parentSession: 'creator', delegationDepth: 1, agentPreset: preset, isSeeded: seeded,
    })
    await f.start(child); await f.step(child, [user('task', 'independent-reviewer', {kind:'user'})]);
    assert.equal(f.calls.find(x => x.script === 'subagent-brief')?.payload.agent_type, expected)
    await f.dispose()
  }
})

test('compaction is a pair: checkpoint, restore once on success, never follow up with KEEP text', async () => {
  const f = fixture(), a = f.newAgent(); await f.start(a)
  const compact = id => ({compactionId:id,turn:null})
  f.event(a,'compaction/start',compact('x'))
  f.event(a,'compaction/end',{...compact('x'),error:'failed'})
  f.event(a,'compaction/start',compact('y'))
  f.event(a,'compaction/end',compact('y')); f.event(a,'compaction/end',compact('y'))
  await f.step(a)
  assert.deepEqual(f.calls.map(x=>x.script), ['session-start','claude-bp-mod','checkpoint','checkpoint','session-start'])
  assert.equal(f.calls.at(-1).payload.source,'compact'); assert.equal(a.injections.length,2); assert.deepEqual(a.wakes,[])
  await f.dispose()
})

test('worktree record is an observation of the actual cwd, not a second checkout or inherited ownership', async () => {
  const f = fixture(), a = f.newAgent(); a.session.inheritedEventCount = 2; await f.start(a)
  const record = { path:'/repo',branch:'native',baseCommit:'abc',repositoryRoot:'/main' }
  for (let i=0;i<3;i++) f.event(a,'plugin:worktree/created',record,{ ignorable:true })
  f.event(a,'plugin:worktree/created',{ ...record,path:'/stale' },{ ignorable:true })
  f.event(a,'plugin:worktree/created',record)
  await f.step(a)
  assert.equal(f.calls.filter(x=>x.opts.args?.[0]==='worktree-observed').length,1)
  assert.equal(f.calls.some(x=>x.script==='worktree-create'),false)
  await f.dispose()
})

test('completed root turn only: idle maintenance receives child activity and bounded, producer-owned rewakes', async () => {
  const f = fixture(async s=>s==='evidence-gate-after-the-turn'?block:ok), a=f.newAgent(); await f.start(a)
  const child = { runId:'epoch1', parentSessionId:a.id,id:'child',local:true }
  f.emit('subagent/start',child); f.finish(a,1,'aborted'); await turn(); assert.deepEqual(a.wakes,[])
  f.finish(a,2); await turn()
  const check = f.calls.at(-1); assert.equal(check.script,'evidence-gate-after-the-turn'); assert.equal(check.opts.timeout,3600000)
  assert.equal(check.payload.last_assistant_message,'Result PR #17'); assert.equal(check.payload.background_tasks[0].id,'child'); assert.equal(check.payload.stop_hook_active,false)
  assert.equal(a.wakes[0].source.round,1); assert.notEqual(a.wakes[0].source.kind,'user'); assert.equal(a.wakes[0].content[0].text,block.stderr)
  f.emit('subagent/end',child); f.finish(a,3,'completed',a.wakes[0]); await turn()
  assert.equal(f.calls.at(-1).payload.stop_hook_active,true); assert.deepEqual(f.calls.at(-1).payload.background_tasks,[])
  f.finish(a,4,'completed',{...a.wakes[0], source:{...a.wakes[0].source,round:8}}); await turn()
  assert.equal(a.wakes.length,2)
  await f.dispose()
})

test('replacement input, explicit Stop and disposal cancel the running gate; late exit 2 never wakes agent', async () => {
  let resolve, started
  const f = fixture(async (s,p,o)=> {
    if (s!=='evidence-gate-after-the-turn') return ok
    started=o.signal; return new Promise(done=>{ resolve=()=>done(block) })
  }), a = f.newAgent(); await f.start(a)
  for (let i=0; i<3; i++) {
    f.finish(a,i); await turn(); assert.equal(started.aborted,false)
    if (i===0) f.splice(a,user('new','pause'))
    if (i===1) a.maintenance.abort()
    if (i===2) f.emit('agent/disposed',{agent:a})
    assert.equal(started.aborted,true); resolve(); await turn(); assert.deepEqual(a.wakes,[])
  }
  await f.dispose()
})

test('irrelevant high-volume events incur no Python/transcript reads and the waterfall does not swallow downstream errors', async () => {
  const f=fixture(), a=f.newAgent(); await f.start(a)
  const n=f.calls.length
  for(let i=0;i<5000;i++) f.event(a,'step/start',{step:i,turn:1})
  const boom=new Error('other plugin failed'); await assert.rejects(f.step(a,[],async()=>{throw boom}),error=>error===boom)
  assert.equal(f.calls.length,n); await f.dispose()
})
