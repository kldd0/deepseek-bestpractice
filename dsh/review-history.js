import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

// No query/live fallback and no profile search: use the attached backend and
// the exact child address. stat establishes that this isn't a deferred writer;
// the independent read handle natively decodes both JSONL and JSONL.zst.
const covers = (root, file) => {
  const rel = relative(root, file)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
const sameIdentity = (a, b) => a?.id === b.id && a?.createdAt === b.createdAt && a?.formatVersion === b.formatVersion &&
  a?.cwd === b.cwd && a?.origin === 'subagent' && a?.isSeeded === false && a?.parentSession === b.parentSession &&
  a?.agentPreset === 'bp-independent-reviewer' && a?.delegationDepth === b.delegationDepth

async function privateHistoryPath(ctx, path, agent, parent) {
  if (!isAbsolute(path) || typeof process.getuid !== 'function' || await realpath(path) !== path) return false
  const file = await lstat(path), dir = await lstat(dirname(path)), uid = process.getuid()
  if (!file.isFile() || file.nlink !== 1 || !dir.isDirectory() || file.uid !== uid || dir.uid !== uid ||
      (file.mode & 0o022) || (dir.mode & 0o022)) return false
  for (const actor of [agent, parent]) {
    const policy = ctx.sandboxPolicy.resolve({ session: actor.session })
    if (!['workspace-write', 'read-only'].includes(policy.mode)) return false
    for (const root of [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]) {
      if (root && covers(await realpath(root), path)) return false
    }
  }
  return true
}

export function persistedReviewReceiver(ctx, bridge) {
  return async (receipt, { agent, parent, signal, expectedCwd, ticket, evidence }) => {
    const session = agent.session
    if (!ticket || session.inheritedEventCount !== 0 || evidence.length !== 5 ||
        receipt.session_id !== session.id || receipt.parent_session_id !== session.header.parentSession) return false
    const offset = evidence[0].seq, len = evidence.at(-1).seq - offset + 1
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(len) || len < evidence.length || len > 256 ||
        !evidence.every((event, i) => Number.isSafeInteger(event.seq) && (!i || evidence[i - 1].seq < event.seq))) return false
    signal = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
    signal.throwIfAborted()
    if (ctx.sessions.get(session.id) !== session || !await ctx.sessions.flush(session)) return false
    signal.throwIfAborted()
    const persisted = ctx.sessionPersistence
    const snap = await persisted.stat(session.id, { signal })
    if (!sameIdentity(snap?.header, session.header) || snap.location?.kind !== 'jsonl' ||
        !Number.isSafeInteger(snap.sizeBytes) || snap.sizeBytes < 1 || snap.sizeBytes > 8 * 1024 * 1024 ||
        !await privateHistoryPath(ctx, snap.location.path, agent, parent)) return false
    const handle = await persisted.open(session.id, 'read', { signal })
    try {
      if (!sameIdentity(handle.header, session.header) || handle.inheritedEventCount !== 0) return false
      const { events } = await handle.read(offset, len, { signal })
      if (!Array.isArray(events) || events.length !== len ||
          !evidence.every(event => isDeepStrictEqual(event, events[event.seq - offset]))) return false
    } finally { await handle.close() }
    signal.throwIfAborted()
    if (ctx.sessions.get(session.id) !== session || ctx.sessions.get(parent.session.id) !== parent.session ||
        bridge.identity(parent).cwd !== expectedCwd) return false
    return bridge.recordReviewDelivery(agent, receipt, ticket, { signal, expectedCwd })
  }
}
