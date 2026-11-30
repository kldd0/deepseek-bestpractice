// The only process boundary in the port. Never interpret hook commands as shell
// source, and never satisfy a failed confined call by retrying it on the Host.
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../plugin/', import.meta.url))
const reviewReader = fileURLToPath(new URL('./review-material-reader.py', import.meta.url))
const hookMap = JSON.parse(readFileSync(join(ROOT, 'hooks/hooks.json'), 'utf8')).hooks
const timeouts = new Map()
for (const groups of Object.values(hookMap)) {
  for (const group of groups) for (const hook of group.hooks) {
    const script = /^"\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/([\w-]+)"$/.exec(hook.command)?.[1]
    if (!script) throw new Error(`Unsupported bestpractice hook declaration: ${hook.command}`)
    timeouts.set(script, (hook.timeout ?? 60) * 1000)
  }
}
const moduleActions = new Set(['digest', 'roster', 'board', 'skill', 'skill-read', 'rules-heard', 'rules-loaded', 'map', 'settings', 'worktree-observed'])
const binding = Symbol('bestpractice calling session')

function validate(script, args) {
  if (script === 'claude-bp-mod' && args.length === 1 && moduleActions.has(args[0])) return
  if (!timeouts.has(script) || args.length !== 0) throw new Error(`Unknown bestpractice operation: ${script}`)
}

async function interpreter(subprocess, signal) {
  for (const [name, args] of [['python3', []], ['py', ['-3']], ['python', []]]) {
    try { return [await subprocess.resolveExecutable(name, undefined, signal), ...args] }
    catch (error) { if (error.code !== 'SUBPROCESS_EXECUTABLE_NOT_FOUND') throw error }
  }
  throw new Error('Best practice requires Python 3.9+ on the DSH Host PATH')
}

export function createBridge(ctx, transcripts) {
  const lifetime = new AbortController()
  const pending = new Set()
  let python

  function identity(agent) {
    const session = agent.session
    const cwd = ctx.workingDirectory.get(session)
    if (!session.id || !isAbsolute(cwd)) throw new Error('Best practice needs a session and an absolute working directory')
    return { cwd, session_id: session.id, [binding]: session }
  }

  async function execute(script, payload, options, readReview) {
    const args = options.args ?? []
    if (!readReview) validate(script, args)
    const id = payload.session_id ?? payload.session
    const session = payload[binding] ?? ctx.agents.get(id)?.session
    if (!session || session.id !== id || !isAbsolute(payload.cwd)) throw new Error('Cannot bind hook to its calling DSH session')
    const timeout = options.timeout ?? timeouts.get(script) ?? 20_000
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout), ...(options.signal ? [options.signal] : [])])
    signal.throwIfAborted()
    python ??= await interpreter(ctx.subprocess, signal)
    let argv = [...python, '-I', '-S', '-B', '-X', 'utf8', ...(readReview ? [reviewReader, join(ROOT, 'lib'), payload.cwd, readReview] : [join(ROOT, 'bin', script), ...args])]
    const policy = ctx.sandboxPolicy.resolve({ session })
    if (policy.mode !== 'danger-full-access') argv = (await ctx.sandbox.confine(argv, policy, signal)).argv
    signal.throwIfAborted()
    // DSH scrubs its child environment. Do not spread process.env: that
    // would silently restore ambient credentials removed by the provider.
    const handle = ctx.subprocess.spawn({ argv, cwd: payload.cwd, signal, graceMs: 1000,
      env: { CLAUDE_CODE_SESSION_ID: id, DSH_SESSION_ID: id, CLAUDE_PROJECT_DIR: session.header.cwd ?? payload.cwd,
        CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_BESTPRACTICE_NO_HANDOVER: '1', BESTPRACTICE_HOST: 'dsh' },
      stdio: { stdin: { data: JSON.stringify(payload) }, stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 64 * 1024 } },
    })
    const { exitCode } = await handle.done
    signal.throwIfAborted()
    const out = handle.collected.stdout.readFrom(0)
    const err = handle.collected.stderr.readFrom(0)
    if (out.lossy) throw new Error(`Incomplete bestpractice response from ${script}`)
    return { code: exitCode ?? 1, stdout: out.text, stderr: err.text }
  }

  function track(task) {
    pending.add(task)
    return task.finally(() => pending.delete(task))
  }

  return {
    root: ROOT, identity,
    promptAt: (agent, seq) => transcripts.promptAt(agent, seq),
    async payload(agent, extra = {}) {
      const base = identity(agent)
      return { ...base, ...extra, session_id: base.session_id, transcript_path: await transcripts.pathFor(agent) }
    },
    run: (script, payload, options = {}) => track(execute(script, payload, options)),
    // Fixed module and file read under the exact child's policy; no input path.
    async prepareReview(agent, { signal, expectedCwd, parentSessionId }) {
      const data = identity(agent)
      if (data.cwd !== expectedCwd) return
      const out = await track(execute('review-material-reader', { ...data, parent_session_id: parentSessionId }, { signal, timeout: 18_000 }, 'prepare'))
      if (out.code === 0 && out.stdout.length < 16 * 1024) return JSON.parse(out.stdout)
    },
    async verifyReviewRead(agent, manifest, range, { signal, expectedCwd }) {
      const data = identity(agent)
      if (data.cwd !== expectedCwd) return false
      const out = await track(execute('review-material-reader', { ...data, manifest, range }, { signal, timeout: 15_000 }, 'verify'))
      return out.code === 0 && out.stdout.trim() === 'ok'
    },
    async recordReviewDelivery(agent, receipt, ticket, { signal, expectedCwd }) {
      const data = identity(agent)
      if (data.cwd !== expectedCwd || receipt.session_id !== data.session_id ||
          receipt.parent_session_id !== agent.session.header.parentSession) return false
      const fields = ['branch', 'base', 'merge_base', 'head', 'patch_id', 'sha256', 'bytes', 'parent_session_id', 'message_id']
      const payload = { ...data, ...Object.fromEntries(fields.map(k => [k, receipt[k]])), delivery_token: ticket }
      const out = await track(execute('review-material-reader', payload, { signal, timeout: 18_000 }, 'record'))
      return out.code === 0 && JSON.parse(out.stdout).recorded === true
    },
    async dispose() {
      lifetime.abort()
      await Promise.allSettled([...pending])
      await transcripts.dispose()
    },
  }
}
