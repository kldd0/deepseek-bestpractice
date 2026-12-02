import { randomUUID } from 'node:crypto'

// User-role envelopes are not authorship. All material supplied by this adapter
// carries our OWN source, including continuations (never `source.kind: 'user'`).
export const SOURCE = 'deepseek-bestpractice'
export function message(text, hook, fields = {}) {
  return { id: randomUUID(), role: 'user', source: { kind: SOURCE, hook, ...fields }, content: [{ type: 'text', text }] }
}

export function textOf(message, limit) {
  let text = ''
  for (const block of message?.content ?? []) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    text += (text ? '\n' : '') + block.text.slice(0, limit - text.length)
    if (text.length >= limit) break
  }
  return text.slice(0, limit)
}

export function hookContext(result, hook) {
  if (result?.code !== 0 || typeof result.stdout !== 'string' || result.stdout.length > 128_000) return ''
  try {
    const out = JSON.parse(result.stdout).hookSpecificOutput
    // Don't slice a successfully fenced context in half. Reject oversized answers.
    return out?.hookEventName === hook && typeof out.additionalContext === 'string' && out.additionalContext.length <= 12_000
      ? out.additionalContext : ''
  } catch { return '' }
}

export function unboundMerge(result) {
  if (result?.code !== 0 || typeof result.stdout !== 'string' || result.stdout.length > 128) return false
  try {
    const notice = JSON.parse(result.stdout)
    return notice?.approvalCapture === 'repo_unresolved' && notice.kind === 'merge' && Object.keys(notice).length === 2
  } catch { return false }
}

export function diagnostic(ctx, hook, why) {
  // No child output, paths, prompts or credentials in deployment logs.
  ctx.logger?.warn?.(`deepseek-bestpractice: ${hook}: ${why}`)
}

// A transcript read (or earlier queued hint) is not a lock on admitting input.
// Never proceed to spawn if cancellation won; the bridge itself drains processes.
export function untilAbort(task, signal) {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve, reject) => {
    const abort = () => resolve(undefined)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(task).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function lifecycleCalls(ctx, bridge, agent, lifetime) {
  return async (script, extra, { signal, timeout, operation, expectedCwd } = {}) => {
    const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
    if (combined.aborted) return
    try {
      const data = operation && bridge.identity
        ? { ...bridge.identity(agent), ...extra }
        : await untilAbort(bridge.payload(agent, extra), combined)
      if (combined.aborted || (expectedCwd !== undefined && data.cwd !== expectedCwd)) return
      const result = await bridge.run(script, operation ? { ...data, session: data.session_id } : data, {
        timeout, signal: combined, ...(operation ? { args: [operation] } : {}),
      })
      if (!combined.aborted) {
        if (result?.code !== 0 && !(script === 'evidence-gate-after-the-turn' && result?.code === 2)) {
          diagnostic(ctx, operation || script, `exit ${Number.isInteger(result?.code) ? result.code : 'unknown'}`)
        }
        return result
      }
    } catch {
      if (!combined.aborted) diagnostic(ctx, operation || script, 'could not run')
    }
  }
}

export function worktreeRecord(event) {
  if (event.ignorable !== true) return
  const data = event.data
  if (!data || !['path', 'branch', 'baseCommit', 'repositoryRoot'].every(key => typeof data[key] === 'string' && data[key].length > 0)) return
  return { path: data.path, branch: data.branch, baseCommit: data.baseCommit, repositoryRoot: data.repositoryRoot }
}
