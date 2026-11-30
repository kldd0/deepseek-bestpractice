import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { installBoard } from '../dsh/board.js'

const path = '/api/deepseek-bestpractice.board'
const url = `http://dsh.internal${path}`
const agent = { session: { id: 'mine', header: {} } }
const identity = a => ({ cwd: process.cwd(), session_id: a.session.id })
const ok = value => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
const tick = () => new Promise(resolve => setImmediate(resolve))

function mount(overrides = {}) {
  let route
  const undo = []
  const ctx = {
    effect: start => undo.push(start()),
    agents: { get: id => id === 'mine' ? agent : id === 'child' ? { session: { header: { origin: 'subagent' } } } : undefined },
    connection: { fetch: { register(spec) { route = spec; return () => {} } } },
  }
  const ledger = []
  installBoard(ctx, { payload: identity, run(...args) { ledger.push(args); return ok({}) }, ...overrides })
  return { route, ledger, read: (q = '?sessionId=mine', signal) => route.fetch(new Request(url + q, { signal })),
    dispose: () => undo.reverse().forEach(f => f()) }
}

test('host reads an authenticated exact route; only the live main agent provides identity', async () => {
  const { route, ledger, read } = mount()
  assert.equal(route.path, path)
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')
  for (const [q, status] of [['', 400], ['?sessionId=mine&cwd=/tmp', 400], ['?sessionId=mine&sessionId=a', 400],
    ['?sessionId=cold', 404], ['?sessionId=child', 404]]) assert.equal((await read(q)).status, status)
  assert.equal(ledger.length, 0)
  const response = await read()
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await response.json(), { line: '', rows: [] })
  assert.equal(ledger.length, 1)
  const [script, body, opts] = ledger[0]
  assert.equal(script, 'claude-bp-mod')
  assert.deepEqual(body, { cwd: process.cwd(), session: 'mine' })
  assert.deepEqual(opts.args, ['board']); assert.equal(opts.timeout, 20_000); assert.ok(opts.signal instanceof AbortSignal)
})

test('host sends only display data and rejects failures without leaking output', async () => {
  const readResult = async run => mount({ run }).read()
  const good = await readResult(() => ok({ line: 'line', rows: [7, '<a>'], other: 'private' }))
  assert.deepEqual(await good.json(), { line: 'line', rows: ['<a>'] })
  for (const run of [() => ({ code: 1, stderr: 'private' }), () => ({ code: 0, stdout: 'private' }),
    () => ok({ error: 'private' }), () => ok({ failed: true }), () => ok([]), () => ok(null), () => { throw Error('private') }]) {
    const bad = await readResult(run)
    assert.equal(bad.status, 503); assert.equal(await bad.text(), '')
  }
  const { read, ledger } = mount({ identity: () => ({ cwd: 'relative', session_id: 'mine' }) })
  assert.equal((await read()).status, 404); assert.equal(ledger.length, 0)
})

test('host cancels reads on request abort or plugin unload', async () => {
  for (const cancel of ['request', 'plugin']) {
    let started
    const ready = new Promise(resolve => { started = resolve })
    const instance = mount({ run: (_, __, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(ok({ line: 'late' })), { once: true }); started()
    }) })
    const controller = new AbortController()
    const pending = instance.read(undefined, controller.signal)
    await ready
    if (cancel === 'request') controller.abort(); else instance.dispose()
    assert.equal((await pending).status, 503)
  }
})

// The npm Harness loads under plain Node in CI; only a Desktop ASAR needs Electron.
// A missing dependency in an installed runtime must fail this test, not skip it.
test('installed DSH carrier: a non-owner cannot reach the route; teardown withdraws it', {
  skip: !process.env.DSH_INSTALL_DIR || (process.env.DSH_INSTALL_DIR.split(/[\\/]/).some(part => part.endsWith('.asar')) && !process.versions.electron),
}, async () => {
  const req = createRequire(`${process.env.DSH_INSTALL_DIR}/package.json`)
  const { Context } = req('@deepseek-ai/cordis')
  const { HostConnectionService } = req('@deepseek-ai/dsh-client-connection')
  const ctx = new Context()
  try {
    const connection = new HostConnectionService(ctx, [], {})
    const handler = connection.createSharedFetchHandler('/api')
    ctx.provide('agents', { get: () => agent })
    let calls = 0
    const plugin = ctx.plugin({ inject: ['connection', 'agents'], apply(scope) {
      installBoard(scope, { identity, run() { calls++; return ok({ line: 'signed in', rows: [] }) } })
    } })
    await plugin.await()
    const request = new Request(url + '?sessionId=mine')
    assert.equal((await handler.fetch(request, { principal: { kind: 'viewer' } })).status, 403)
    assert.equal(calls, 0)
    assert.equal((await (await handler.fetch(request, connection.browserPeer)).json()).line, 'signed in')
    assert.equal(calls, 1)
    await plugin.dispose()
    assert.equal((await handler.fetch(request, connection.browserPeer)).status, 404)
  } finally { await ctx.fiber.dispose() }
})

// Unit-test the browser loader registration and reader without emulating React,
// a DOM, or the host shell. The reader only needs Fetch, a clock and openTurn.
function client() {
  let mod, interval, listener, turn
  const calls = [], views = []
  const sandbox = {
    window: { __ModuleLoader__: { load: m => { mod = m } } }, URLSearchParams, AbortController,
    setInterval(f, ms) { assert.equal(ms, 60_000); interval = f; return 1 },
    clearInterval() { interval = undefined },
    fetch: (url, opts) => new Promise(resolve => calls.push({ url, opts, resolve })),
  }
  runInNewContext(readFileSync(new URL('../dsh/board-client.js', import.meta.url), 'utf8'), sandbox)
  assert.equal(mod.id, '@local/deepseek-bestpractice')
  const plugin = mod.factory(name => { assert.equal(name, 'react'); return {} })
  const openTurn = { getSnapshot: () => turn, subscribe(f) { listener = f; return () => { listener = undefined } } }
  return { plugin, calls, views, start(id) { return plugin.watchBoard(id, openTurn, view => views.push(structuredClone(view))) },
    setTurn(n) { turn = n; listener?.() }, poll() { interval?.() }, stopped() { return !interval && !listener } }
}

test('browser client registers a view-only /sessions action and a localized session dock', () => {
  const { plugin } = client()
  let command, slot
  const ctx = { effect: cb => cb(), locale: { bind: () => k => k, register: () => () => {} },
    commandUi: { register: c => { command = c; return () => {} } }, slots: {
      inject: (_, cb) => cb(), register: (spec, render) => { slot = { spec, render }; return () => {} },
    } }
  plugin.apply(ctx)
  assert.equal(slot.spec.name, 'conversation.composer.dock'); assert.ok(slot.spec.locale)
  assert.equal(command.name, 'sessions'); assert.equal(command.ui.kind, 'action')
  assert.equal(command.available({ sessionId: 'closed' }), false)
  assert.equal(slot.render({ sessionId: 'child', useSession: f => f({ subagent: {}, removed: false }) }), null)
})

test('visible board refreshes on open, main turn settlement and timer; failures preserve then empty clears', async () => {
  const cl = client(), feed = cl.start('s &?')
  assert.equal(cl.calls[0].url, 'api/deepseek-bestpractice.board?sessionId=s+%26%3F')
  assert.equal(cl.calls[0].opts.credentials, 'same-origin')
  cl.calls[0].resolve(Response.json({ line: 'one', rows: ['row'] })); await tick()
  cl.setTurn(7); assert.equal(cl.calls.length, 1)
  cl.setTurn(undefined); assert.equal(cl.calls.length, 2)
  cl.calls[1].resolve(new Response(null, { status: 503 })); await tick()
  assert.deepEqual(cl.views.at(-1), { line: 'one', rows: ['row'], state: 'failed' })
  cl.poll(); cl.calls[2].resolve(Response.json({ line: '', rows: [] })); await tick()
  assert.deepEqual(cl.views.at(-1), { line: '', rows: [], state: 'ready' })
  feed.dispose(); assert.equal(cl.stopped(), true)
})

test('owners see retry on first failure and on stale status even when collapsed; no data is not a quiet repository', async () => {
  const cl = client(), feed = cl.start('active')
  const face = (open = false) => structuredClone(cl.plugin.presentation(cl.views.at(-1), open, key => key))
  cl.calls[0].resolve(new Response(null, { status: 503 })); await tick()
  assert.deepEqual(face(), { summary: 'failed', detail: null, retry: true })
  cl.poll(); cl.calls[1].resolve(Response.json({ line: 'bestpractice · no other session', rows: [] })); await tick()
  assert.deepEqual(face(true), { summary: 'bestpractice · no other session', detail: 'empty', retry: false })
  cl.poll(); cl.calls[2].resolve(new Response(null, { status: 503 })); await tick()
  assert.deepEqual(face(), { summary: 'stale · bestpractice · no other session', detail: 'failed', retry: true })
  cl.poll(); cl.calls[3].resolve(Response.json({ line: '', rows: [] })); await tick()
  assert.equal(face(), null)
  assert.deepEqual(face(true), { summary: 'sessions', detail: 'unavailable', retry: false })
  cl.poll(); cl.calls[4].resolve(new Response(null, { status: 403 })); await tick()
  assert.equal(face(), null); assert.equal(face(true), null)
  feed.dispose()
})

test('superseded and disposed reads cannot draw, and permission denial clears cached content', async () => {
  const cl = client(), feed = cl.start('a')
  const latest = feed.refresh(); assert.equal(cl.calls[0].opts.signal.aborted, true)
  cl.calls[1].resolve(Response.json({ line: 'new', rows: [] })); await latest
  cl.calls[0].resolve(Response.json({ line: 'old', rows: [] })); await tick()
  assert.equal(cl.views.length, 1); assert.equal(cl.views[0].line, 'new')
  cl.poll(); cl.calls[2].resolve(new Response(null, { status: 403 })); await tick()
  assert.equal(feed.allowed(), false); assert.deepEqual(cl.views.at(-1), { state: 'denied', line: '', rows: [] })
  cl.poll(); assert.equal(cl.calls.length, 3); feed.dispose()
  const other = client(), second = other.start('b'); second.dispose()
  assert.equal(other.calls[0].opts.signal.aborted, true)
  other.calls[0].resolve(Response.json({ line: 'after disposal', rows: [] })); await tick()
  assert.equal(other.views.length, 0)
})
