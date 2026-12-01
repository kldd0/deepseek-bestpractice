// Disposable Host-side compatibility view, not a Session log or a grant ledger.
// No raw streams, hidden reasoning, file attachments, fork prefix, or injected context.
import { lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { normalizeTool } from './tool-names.js'

const nonempty = value => typeof value === 'string' && value.trim() !== ''
const textBlocks = blocks => Array.isArray(blocks) ? blocks.flatMap(b =>
  b?.type === 'text' && typeof b.text === 'string' ? [{ type: 'text', text: b.text }] : []) : []

/** Source predicate only. Call on a FIRST own inbox insertion, not on a model-facing rewrite. */
export function humanPrompt(session, message) {
  const h = session?.header, s = message?.source
  if (!h || h.origin !== undefined || (h.delegationDepth ?? 0) !== 0 ||
      message?.role !== 'user' || !nonempty(message.id) || s?.kind !== 'user' ||
      !nonempty(s.rpcId) || Object.keys(s).some(k => !['kind', 'rpcId', 'clientTimeZone'].includes(k))) return null
  // user-rpc is the extension's name, NOT source.kind. Plain 'user' without an
  // RPC receipt is also used by subagent initial prompts. Non-owner RPC callers
  // have principal. File/image blocks are never opened or interpreted as text.
  const text = textBlocks(message.content).map(b => b.text).join('\n')
  return text.trim() ? text : null
}

function projection(session, arrivals) {
  const { header, inheritedEventCount: cut } = session
  if (!Number.isSafeInteger(cut) || cut < 0) throw Error('Missing Session fork boundary')
  const side = header.origin === 'subagent'
  const seen = new Set(), requests = new Set(), spawns = new Set(), children = new Map()
  const callsByChild = new Map(), settled = new Set()
  let cwd = header.cwd, busy = false

  return function rows(e) {
    const d = e.data, out = []
    const row = value => out.push({ sessionId: header.id, cwd, timestamp: new Date(e.time).toISOString(),
      isSidechain: side, ...value })
    function report(id) {
      // Don't interpolate arbitrary text into the queue-operation (a particularly
      // permissive legacy reader). Only this synthetic, closed notice is emitted.
      if (/^[a-zA-Z0-9_.:|/-]+$/u.test(id)) row({ type: 'queue-operation', operation: 'enqueue',
        content: `<task-notification><tool-use-id>${id}</tool-use-id></task-notification>` })
    }
    if (e.type === 'agent/inbox/spliced' || e.type === 'user/message') {
      const inbox = e.type === 'agent/inbox/spliced'
      for (const m of inbox ? d.inserted : [d]) {
        if (nonempty(m.source?.rpcId)) {
          const rpc = m.source.rpcId, first = !seen.has(m.id) && !requests.has(rpc)
          seen.add(m.id); requests.add(rpc)
          const text = humanPrompt(session, m)
          // An inherited pending message can be reinserted on the owned side of
          // a fork. An edited queue item retains the original owner's source. A
          // pre-step plugin can rewrite the admitted content. None is a new word.
          if (!inbox || !first || text === null || e.seq < cut || d.inserted.length !== 1 || d.removedCount || d.outcome ||
              !['next-turn', 'next-step'].includes(d.target)) continue
          // Keep a reference to the immutable committed message, not a second
          // copy of its content. Live hooks ask about the exact insertion seq.
          arrivals.set(e.seq, m)
          if (busy) {
            row({ type: 'queue-operation', operation: 'enqueue', content: text })
            row({ type: 'attachment', uuid: m.id, attachment: { type: 'queued_command',
              origin: { kind: 'human' }, source_uuid: m.id, commandMode: 'prompt', prompt: text } })
          } else row({ type: 'user', uuid: m.id, promptId: m.id, origin: { kind: 'human' },
            message: { role: 'user', content: text } })
        } else if (e.seq >= cut && m.source?.kind === 'subagent-settled') {
          const child = m.source.senderSessionId
          if (!settled.has(child)) {
            settled.add(child)
            if (callsByChild.has(child)) report(callsByChild.get(child))
          }
        }
      }
      return out
    }
    if (e.seq < cut) return out
    switch (e.type) {
      case 'turn/start': busy = true; break
      case 'turn/end': busy = false; break
      case 'working-directory/change': cwd = d.cwd; break
      case 'compaction/summary':
        // Retain original chronological evidence; the model summary, even if
        // it quotes +merge, is not a new message from the person.
        row({ type: 'system', subtype: 'compact_boundary' }); break
      case 'subagent/catalog':
        if (d.version === 3 && nonempty(d.name)) children.set(d.name, d.childId)
        break
      case 'assistant/message': {
        if (e.surfaceOp !== 'append') break
        const m = d.message, content = []
        for (const b of m.content) {
          if (b.type === 'text') content.push({ type: 'text', text: b.text })
          if (b.type !== 'tool-call') continue
          let args
          try { args = JSON.parse(b.arguments) } catch { args = null }
          const { name, input } = normalizeTool(b.name, args && typeof args === 'object' && !Array.isArray(args) ? args : {})
          if (name === 'Agent' || name === 'Task') spawns.add(b.id)
          content.push({ type: 'tool_use', id: b.id, name, input })
        }
        const u = d.usage
        row({ type: 'assistant', uuid: m.id, message: { id: m.id, role: 'assistant', model: m.source.model,
          content, ...(u ? { usage: { input_tokens: u.inputTokens, output_tokens: u.outputTokens,
            cache_read_input_tokens: u.cacheReadTokens, cache_creation_input_tokens: u.cacheWriteTokens } } : {}) } })
        break
      }
      case 'tool/result': {
        if (e.surfaceOp !== 'append') break
        const m = d.message, call = m.toolCallId
        const spawn = spawns.delete(call) && !m.isError
        const child = spawn && d.meta?.kind === 'activation' ? children.get(d.meta.name) : undefined
        if (child) callsByChild.set(child, call)
        row({ type: 'user', uuid: m.id, isMeta: true, origin: { kind: 'tool' },
          ...(spawn ? { toolUseResult: { status: 'async_launched', agentId: child || '' } } : {}),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call,
            is_error: m.isError === true, content: textBlocks(m.content) }] } })
        if (child && settled.has(child)) report(call)
        break
      }
    }
    return out
  }
}

const cacheSegments = { darwin: ['Library', 'Caches'], win32: ['AppData', 'Local'] }[process.platform] || ['.cache']
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino
const inside = (root, candidate) => {
  const tail = path.relative(root, candidate)
  return !path.isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${path.sep}`)
}
async function checkedDirectory(dir, privateOnly) {
  const s = await lstat(dir)
  if (!s.isDirectory() || (process.getuid && (process.getuid() !== s.uid ||
      (s.mode & (privateOnly ? 0o077 : 0o022)) !== 0))) throw Error('Unsafe transcript parent directory')
  return realpath(dir)
}

/** tmpDir, if supplied, is an existing private Host-only parent, not a Session-controlled path. */
export function createTranscriptStore(ctx, { tmpDir } = {}) {
  const states = new Map(), closing = new Set()
  let disposed = false, disposal
  if (tmpDir !== undefined && !path.isAbsolute(tmpDir)) throw Error('Transcript parent must be absolute')
  async function cacheParent(session) {
    if (tmpDir !== undefined) return checkedDirectory(tmpDir, true)
    let dir = await realpath(homedir())
    const segments = [...cacheSegments, 'deepseek-bestpractice']
    await assertPhysicalRoots(session, path.join(dir, ...segments))
    for (const segment of segments) {
      dir = path.join(dir, segment)
      await mkdir(dir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e })
      await checkedDirectory(dir, segment === 'deepseek-bestpractice')
    }
    return dir
  }
  async function boot(s) {
    const physical = await cacheParent(s.session)
    await assertPhysicalRoots(s.session, physical)
    s.dir = await mkdtemp(path.join(physical, 'transcript-'))
    s.directoryIdentity = await lstat(s.dir)
    s.path = path.join(s.dir, 'session.jsonl')
    s.file = await open(s.path, 'wx', 0o600)
    s.identity = await s.file.stat()
    const obs = await ctx.sessionQuery.observeSession(s.session.id, { projectionMode: 'none' })
    try {
      // DSH 0.2.2 live observations expose the EXACT frozen header of that
      // Session generation. A replacement with the same id must never leak in.
      if (obs.source !== 'live' || obs.header !== s.session.header || obs.inheritedEventCount !== s.session.inheritedEventCount)
        throw Error('Session generation changed during transcript initialization')
      await append(s, obs.events)
    } finally { obs[Symbol.dispose]() }
  }
  async function assertPhysicalRoots(session, physical) {
    const policy = ctx.sandboxPolicy.resolve({ session })
    for (const root of [policy?.workspaceRoot ?? session.header.cwd ?? process.cwd(), ...(policy?.additionalWritableRoots ?? [])]) {
      if (inside(await realpath(root), physical)) throw Error('Transcript parent overlaps a writable workspace')
    }
  }
  async function append(s, events) {
    let chunk = ''
    for (const e of events) {
      if (e.seq < s.next) continue // replay/live observation overlap
      if (e.seq !== s.next) throw Error('Gap in committed Session transcript events')
      for (const row of s.rows(e)) chunk += JSON.stringify(row) + '\n'
      s.next++
      if (chunk.length >= 128 * 1024) { await s.file.writeFile(chunk); chunk = '' }
    }
    if (chunk) await s.file.writeFile(chunk)
    s.committed = s.next
  }
  function flush(s) {
    if (!s.writing && !s.error) {
      s.writing = (async () => {
        await s.ready
        while (s.pending.length) {
          const batch = s.pending
          s.pending = []
          await append(s, batch)
        }
      })().catch(error => { s.error = error }).finally(() => {
        s.writing = null
        if (s.pending.length && !s.error) flush(s)
      })
    }
    return s.writing
  }
  const offEvent = ctx.on('session/event', (session, event) => {
    const s = states.get(session)
    if (s && !s.error) { s.pending.push(event); flush(s) }
  })
  function close(s) {
    states.delete(s.session)
    const cleanup = (async () => {
      await flush(s) // settles boot too; close partial files even if boot failed
      try { await s.file?.close() } finally {
        // Only ever unlink our exclusively created file. No recursive sweep,
        // not even of our own directory; a replaced directory isn't ours.
        if (s.dir && await realpath(s.dir) === s.dir && sameFile(s.directoryIdentity, await lstat(s.dir))) {
          if (s.file && sameFile(s.identity, await lstat(s.path))) await unlink(s.path)
          await rmdir(s.dir)
        }
      }
    })()
    closing.add(cleanup)
    cleanup.then(() => closing.delete(cleanup), error => { closing.delete(cleanup); ctx.logger?.warn('Transcript cleanup failed: ' + error.message) })
    return cleanup
  }
  const offDisposed = ctx.on('session/disposed', session => {
    const s = states.get(session)
    if (s) void close(s)
  })
  async function current(agent) {
    const session = agent.session
    if (disposed || ctx.agents.get(session.id)?.session !== session) throw Error('No live Session for transcript')
    let s = states.get(session)
    if (!s) {
      const arrivals = new Map()
      s = { session, arrivals, next: 0, rows: projection(session, arrivals), pending: [] }
      states.set(session, s)
      s.ready = boot(s)
    }
    await s.ready
    await assertPhysicalRoots(session, s.dir)
    const cut = session.seq
    do { await flush(s) } while (!s.error && s.committed < cut && s.writing)
    if (s.error) throw s.error
    if (s.committed < cut || await realpath(s.path) !== s.path || !sameFile(s.identity, await lstat(s.path)) ||
        states.get(session) !== s) throw Error('Committed Session transcript unavailable')
    return s
  }
  return {
    async pathFor(agent) { return (await current(agent)).path },
    async promptAt(agent, seq) {
      const s = await current(agent), m = s.arrivals.get(seq)
      return m ? { text: humanPrompt(s.session, m), id: m.id } : null
    },
    dispose() {
      if (!disposed) {
        disposed = true
        offEvent(); offDisposed()
        disposal = Promise.all([...closing, ...[...states.values()].map(close)]).then(() => {})
      }
      return disposal
    },
  }
}
