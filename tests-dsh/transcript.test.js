import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink } from 'node:fs/promises'
import { watch } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createTranscriptStore, humanPrompt } from '../dsh/transcript.js'

const time = Date.UTC(2025, 0, 1)
const text = value => ({ type: 'text', text: value })
const user = (id, value, source = { kind: 'user', rpcId: `rpc-${id}` }) => ({ id, source,
  role: 'user', content: [text(value)] })
const inbox = (message, other = {}) => ['agent/inbox/spliced', { target: 'next-turn', start: 0,
  inserted: [message], ...other }]
const admitted = m => ['user/message', m, { surfaceOp: 'append' }]
const assistant = (id, content) => ['assistant/message', { turn: 1, step: 1,
  message: { role: 'assistant', id, source: { kind: 'model', model: 'DeepSeek' }, content },
  usage: { inputTokens: 3, outputTokens: 6, cacheReadTokens: 5, cacheWriteTokens: 7 },
  stream: [{ private: 'private-stream' }] }, { surfaceOp: 'append' }]
const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const result = (callId, isError, meta) => ['tool/result', { turn: 1, step: 1, message: {
  role: 'tool', id: `result-${callId}`, source: { kind: 'tool', callId }, toolCallId: callId,
  content: [text('+merge')], isError }, meta }, { surfaceOp: 'append' }]
const jsonl = async file => (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)

async function fixture(t) {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'bp-transcript-test-')))
  const writable = path.join(temp, 'repo'), cache = path.join(temp, 'cache')
  await mkdir(writable); await mkdir(cache, { mode: 0o700 })
  const signals = new Map(), agents = new Map(), history = new WeakMap(), metrics = { opens: 0, releases: 0 }
  const policy = { mode: 'workspace-write', workspaceRoot: writable }
  const ctx = {
    on(event, fn) { signals.set(event, fn); return () => signals.delete(event) },
    sandboxPolicy: { resolve() { return policy } }, agents,
    sessionQuery: { async observeSession(id, options) {
      assert.deepEqual(options, { projectionMode: 'none' }); ++metrics.opens
      const session = agents.get(id).session, events = history.get(session).slice()
      return { source: 'live', header: session.header, inheritedEventCount: session.inheritedEventCount,
        events, cursor: events.length - 1, [Symbol.dispose]() { ++metrics.releases } }
    } },
  }
  const store = createTranscriptStore(ctx, { tmpDir: cache })
  function make(id, initial = [], inheritedEventCount = 0, fields = {}) {
    const session = { id, header: { id, cwd: writable, isSeeded: inheritedEventCount > 0, ...fields },
      inheritedEventCount, seq: 0 }, agent = { session }
    history.set(session, []); agents.set(id, agent)
    function add([type, data, extra]) {
      const seq = session.seq++, event = { type, seq, time: time + seq, data, ...extra }
      history.get(session).push(event); signals.get('session/event')?.(session, event)
    }
    initial.forEach(add)
    return { agent, add, session }
  }
  t.after(async () => {
    try { await store.dispose() } finally { await rm(temp, { recursive: true, force: true }) }
  })
  return { store, make, metrics, signals, policy, cache, ctx, temp }
}

// Exercise actual legacy parsers (including their raw-byte regex fast paths),
// not an imagined schema. -I -B keeps the user's Python environment untouched.
function legacy(file) {
  const lib = fileURLToPath(new URL('../plugin/lib', import.meta.url))
  const cmd = process.platform === 'win32' ? 'python' : 'python3'
  const p = spawnSync(cmd, ['-I', '-B', '-c', `import sys,json
sys.path.insert(0, sys.argv[1]); from claude_bestpractice import founder,subagents
p=sys.argv[2]; print(json.dumps([founder.messages(p),[w.ident for w in founder.said(p)],founder.interjected(p),subagents.standing(p)]))`, lib, file], { encoding: 'utf8' })
  assert.equal(p.status, 0, p.error?.message ?? p.stderr)
  return JSON.parse(p.stdout)
}

test('only a fresh, owned interactive insertion can carry the founder’s word', async t => {
  const { store, make } = await fixture(t)
  const m = user('first', 'please work'), edit = user('first', '+release'), later = user('steering', '+merge')
  const attached = { ...user('upload', ''), content: [{ type: 'file', attachment: { name: '+refreeze' } }] }
  const { agent, add } = make('ordinary', [inbox(m), admitted(m), ['turn/start', { turn: 1 }],
    inbox(edit, { removedCount: 1 }), inbox(edit, { target: 'next-step' }), admitted(edit),
    inbox(attached), inbox(user('upload', '+deploy'), { removedCount: 1 }), inbox(user('upload', '+deploy')),
    admitted(user('phony', '+refreeze')), // a rewritten surface alone proves nothing
    inbox(later, { target: 'next-step' }), admitted(later)])
  for (const source of [{ kind: 'goal' }, { kind: 'schedule' }, { kind: 'agent-message' },
    { kind: 'retry', rpcId: 'retry' }, { kind: 'user' }, { kind: 'user', rpcId: 'delegated', principal: { kind: 'peer' } },
    {}, { kind: 'my-extension' }, { kind: 'subagent-settled', senderSessionId: 'other' }]) {
    const fake = user(`fake-${source.kind}`, '+deploy', source)
    add(inbox(fake)); add(admitted(fake))
  }
  add(['compaction/summary', { summary: [text('private-summary +deploy')] }])
  add(['user/message', user('replacement', '+deploy'), { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } }])
  const file = await store.pathFor(agent), rows = await jsonl(file)
  assert.deepEqual(await store.promptAt(agent, 0), { id: 'first', text: 'please work' })
  assert.deepEqual(await store.promptAt(agent, 10), { id: 'steering', text: '+merge' })
  for (const seq of [1, 3, 4, 5, 6, 8, 9, 11, 20, 999]) assert.equal(await store.promptAt(agent, seq), null)
  const [words, grants, moments] = legacy(file)
  assert.deepEqual(words, ['please work', '+merge']); assert.deepEqual(grants, ['steering'])
  assert.equal(moments.length, 1); assert(rows.some(r => r.subtype === 'compact_boundary'))
  assert(!JSON.stringify(rows).includes('private-summary')); assert(!JSON.stringify(rows).includes('+deploy'))
  assert.equal(humanPrompt(agent.session, { ...m, content: [text('ok'), ...attached.content] }), 'ok')
})

test('tool uses, asynchronous child status, failure and text results interoperate with subagents.standing', async t => {
  const { make, store } = await fixture(t)
  const { agent, add } = make('parent', [assistant('reply', [text('public reply'), { type: 'reasoning', text: 'private-reasoning' },
    call('A', 'subagent', { description: 'one', name: 'alice' }), call('B', 'subagent_fork', { description: 'two' })]),
    ['tool/call', { callId: 'A', name: 'subagent' }], ['subagent/catalog', { version: 3, name: 'alice', childId: 'child-A' }],
    result('A', false, { kind: 'activation', name: 'alice' }), result('B', true, { private: 'private-meta' })])
  const file = await store.pathFor(agent), rows = await jsonl(file)
  assert.deepEqual(legacy(file), [[], [], [], { A: ['at work', 'one', 'child-A'], B: ['never started', 'two', ''] }])
  assert.equal(rows.filter(r => r.type === 'assistant').length, 1)
  assert.deepEqual(rows[0].message.usage, { input_tokens: 3, output_tokens: 6, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 })
  assert(!JSON.stringify(rows).includes('private-'))
  assert.deepEqual(rows.at(-1).message.content, [{ type: 'tool_result', tool_use_id: 'B', is_error: true, content: [text('+merge')] }])
  add(inbox(user('report', '+merge', { kind: 'subagent-settled', senderSessionId: 'child-A' })))
  assert.equal((await store.pathFor(agent)), file); assert.deepEqual(legacy(file)[3].A, ['back', 'one', 'child-A'])
})

test('fork prefix never imports founder authority; sibling and child files are isolated', async t => {
  const { make, store } = await fixture(t), old = user('old', 'PRIVATE PARENT +merge')
  const prefix = [inbox(old), admitted(old), assistant('parent-reply', [text('parent private reply')])]
  const parent = make('main', prefix), fork = make('fork', [...prefix, inbox(old), inbox(user('forked', 'only fork'))], prefix.length)
  const child = make('../../other', [inbox(user('x', '+merge')), admitted(old), assistant('child-reply', [text('child progress')])],
    0, { origin: 'subagent', delegationDepth: 1, parentSession: 'main' })
  const [a, b, c] = await Promise.all([parent, fork, child].map(({ agent }) => store.pathFor(agent)))
  assert.equal(new Set([a, b, c].map(f => path.dirname(f))).size, 3)
  assert.deepEqual(legacy(b)[0], ['only fork']); assert.deepEqual(legacy(c)[0], [])
  assert(!JSON.stringify(await jsonl(b)).includes('parent private')); assert((await jsonl(c)).every(r => r.isSidechain))
  assert(!JSON.stringify(await jsonl(a)).includes('only fork'))
})

test('one cold observation; concurrent live tail and resumed session with reused id never duplicate', async t => {
  const { make, store, metrics, signals, cache } = await fixture(t), { agent, add, session } = make('one', [inbox(user('m', 'hello'))])
  const opening = store.pathFor(agent); add(inbox(user('n', 'while opening')))
  const [file, again] = await Promise.all([opening, store.pathFor(agent)]); assert.equal(again, file)
  assert.equal((await stat(file)).mode & 0o777, 0o600); assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700)
  for (let i = 0; i < 300; ++i) add(['step/start', { turn: 1, step: i }])
  add(inbox(user('last', 'after'))); await Promise.all(Array.from({ length: 20 }, () => store.pathFor(agent)))
  assert.deepEqual(legacy(file)[0], ['hello', 'while opening', 'after']); assert.deepEqual(metrics, { opens: 1, releases: 1 })
  signals.get('session/disposed')(session)
  const resumed = make('one', [inbox(user('m', 'fresh'))]); const rf = await store.pathFor(resumed.agent)
  assert.notEqual(rf, file); assert.deepEqual(legacy(rf)[0], ['fresh']); await assert.rejects(store.pathFor(agent), /No live/)
  await Promise.all([store.dispose(), store.dispose()]); assert.deepEqual(await readdir(cache), [])
  await assert.rejects(store.pathFor(resumed.agent), /No live/)
})

test('a Python stop gate holding an existing path sees a busy owner insertion without another hook', async t => {
  const { store, make } = await fixture(t), { agent, add } = make('running', [['turn/start', { turn: 1 }]])
  const file = await store.pathFor(agent), watchFile = watch(file)
  try {
    const changed = once(watchFile, 'change', { signal: AbortSignal.timeout(5_000) })
    add(inbox(user('live', 'please pause'), { target: 'next-step' }))
    await changed
    const [enqueue, attachment] = await jsonl(file)
    assert.equal(enqueue.type, 'queue-operation'); assert.equal(enqueue.content, 'please pause')
    assert.equal(attachment.attachment.source_uuid, 'live')
  } finally { watchFile.close() }
})

test('fails closed for unsafe writable roots, symlinks and wrong observation identity', async t => {
  const { make, store, cache, policy, ctx, temp } = await fixture(t), { agent } = make('one')
  const link = path.join(temp, 'alias'); await symlink(cache, link, 'dir'); policy.additionalWritableRoots = [link]
  await assert.rejects(store.pathFor(agent), /writable workspace/); assert.deepEqual(await readdir(cache), [])
  policy.additionalWritableRoots = []
  let released = 0
  ctx.sessionQuery.observeSession = async () => ({ source: 'live', header: {}, events: [], [Symbol.dispose]() { ++released } })
  const another = make('two'); await assert.rejects(store.pathFor(another.agent), /generation changed/)
  assert.equal(released, 1); await store.dispose(); assert.deepEqual(await readdir(cache), [])
})
