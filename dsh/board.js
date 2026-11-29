import { isAbsolute } from 'node:path'

const PATH = '/api/deepseek-bestpractice.board'
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }

// Connection authenticates the carrier and refuses *all* non-owner Peers before
// dispatching an exact Fetch route (rpc-host.ts, createSharedFetchHandler).
// A session-scoped projection or a command result in its log would instead
// make this repository-wide data available to readers of just one Session.
export function installBoard(ctx, bridge) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'bestpractice: cancel board reads')
  ctx.effect(() => ctx.connection.fetch.register({
    path: PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const fail = status => new Response(null, { status, headers })
      const query = new URL(request.url).searchParams
      const id = query.get('sessionId')
      if (!id || query.size !== 1) return fail(400)
      try {
        // No caller-supplied paths, activation of cold sessions, or child reads.
        const agent = ctx.agents.get(id)
        if (!agent || agent.session.header.origin === 'subagent') return fail(404)
        const { cwd, session_id } = bridge.identity ? bridge.identity(agent) : await bridge.payload(agent, {})
        if (session_id !== id || typeof cwd !== 'string' || !isAbsolute(cwd)) return fail(404)
        const signal = AbortSignal.any([request.signal, lifetime.signal])
        signal.throwIfAborted()
        const result = await bridge.run('claude-bp-mod', { cwd, session: session_id }, {
          args: ['board'], timeout: 20_000, signal,
        })
        signal.throwIfAborted()
        if (result.code !== 0) return fail(503)
        const board = JSON.parse(result.stdout)
        if (!board || typeof board !== 'object' || Array.isArray(board) || board.failed === true || 'error' in board) {
          return fail(503)
        }
        // Empty success (disabled / no repository) clears the previous board.
        return Response.json({
          line: typeof board.line === 'string' ? board.line : '',
          rows: Array.isArray(board.rows) ? board.rows.filter(row => typeof row === 'string') : [],
        }, { headers })
      } catch {
        // Never expose a command's stdout, stderr, host paths or exception.
        return fail(503)
      }
    },
  }), 'bestpractice: owner-only board route')
}
