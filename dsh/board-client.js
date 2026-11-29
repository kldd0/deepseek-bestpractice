// Standalone DSH browser loader artifact: React comes from the host module table.
window.__ModuleLoader__.load({
  id: '@local/deepseek-bestpractice',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const slot = 'conversation.composer.dock'
    const ns = 'deepseek-bestpractice-board'
    const empty = { line: '', rows: [] }
    const locales = {
      en: { sessions: 'Sessions', description: 'Show sessions, pull requests and suite status for this repository',
        empty: 'No other session, pull request or red suite here.', loading: 'Reading the session board…',
        unavailable: 'No board data. The board may be disabled or the directory may be outside a repository.',
        failed: 'Could not refresh the session board.', stale: 'Last known status', retry: 'Retry' },
      ru: { sessions: 'Сессии', description: 'Показать сессии, пул-реквесты и состояние тестов этого репозитория',
        empty: 'Нет других сессий, пул-реквестов или упавших тестов.', loading: 'Загрузка доски сессий…',
        unavailable: 'Нет данных: доска отключена или текущий каталог находится вне репозитория.',
        failed: 'Не удалось обновить доску сессий.', stale: 'Последние известные данные', retry: 'Повторить' },
      zh: { sessions: '会话', description: '查看此仓库的其他会话、拉取请求和测试状态',
        empty: '没有其他会话、拉取请求或失败的测试。', loading: '正在读取会话面板…',
        unavailable: '没有面板数据。面板可能已禁用，或当前目录不在仓库中。',
        failed: '无法刷新会话面板。', stale: '上次已知状态', retry: '重试' },
    }

    // One reader per mounted ordinary conversation. Nothing here writes a session
    // event, issues a Host command, calls a tool or wakes a model. A refresh that
    // overtakes an older read cancels it, including on session switch or unload.
    function watchBoard(id, openTurn, publish) {
      let active = true, pending, board = empty, allowed = true
      async function refresh() {
        if (!active || !allowed) return
        pending?.abort()
        const abort = pending = new AbortController()
        try {
          const res = await fetch(`api/deepseek-bestpractice.board?${new URLSearchParams({ sessionId: id })}`, {
            credentials: 'same-origin', cache: 'no-store', signal: abort.signal,
          })
          if (abort.signal.aborted) return
          if (res.status === 401 || res.status === 403) {
            allowed = false
            board = empty
            publish({ ...board, state: 'denied' })
            return
          }
          if (!res.ok) throw new Error('board unavailable')
          const next = await res.json()
          if (abort.signal.aborted) return
          if (typeof next?.line !== 'string' || !Array.isArray(next.rows) || !next.rows.every(row => typeof row === 'string')) {
            throw new Error('invalid board')
          }
          board = { line: next.line, rows: next.rows }
          publish({ ...board, state: 'ready' })
        } catch {
          if (!abort.signal.aborted) publish({ ...board, state: 'failed' })
        } finally {
          if (pending === abort) pending = undefined
        }
      }
      let previousTurn = openTurn.getSnapshot()
      const off = openTurn.subscribe(() => {
        const next = openTurn.getSnapshot()
        if (previousTurn !== undefined && previousTurn !== next) void refresh()
        previousTurn = next
      })
      const timer = setInterval(refresh, 60_000)
      void refresh()
      return {
        refresh, allowed: () => active && allowed,
        dispose() { active = false; pending?.abort(); clearInterval(timer); off() },
      }
    }

    // Keep disabled boards and non-owner pages quiet. Failed reads, on the
    // other hand, must not disappear or pass off a cached reading as current.
    function presentation(view, open, t) {
      const retry = view.state === 'failed'
      const hasData = Boolean(view.line || view.rows.length)
      if (view.state === 'denied' || (!open && !hasData && !retry)) return null
      const label = view.line || t('sessions')
      return {
        summary: !retry ? label : hasData ? `${t('stale')} · ${label}` : t('failed'),
        detail: view.state === 'loading' ? t('loading')
          : retry && hasData ? t('failed')
          : view.state === 'ready' && !view.rows.length ? t(hasData ? 'empty' : 'unavailable') : null,
        retry,
      }
    }

    return {
      inject: ['slots', 'locale', 'commandUi', 'uiConversation'],
      watchBoard, presentation,
      apply(ctx) {
        // A Session can have more than one embedded composer. Never route a
        // /sessions action by the globally selected Session or the last mount.
        const mounts = new Map()
        ctx.effect(() => ctx.locale.register(ns, locales), 'bestpractice: board translations')
        const t = ctx.locale.bind(ns)
        ctx.effect(() => ctx.commandUi.register({
          name: 'sessions', label: () => t('sessions'), description: () => t('description'),
          available: ({ sessionId }) => [...(mounts.get(sessionId) || [])].some(panel => panel.allowed()),
          ui: { kind: 'action', run({ sessionId }) { for (const panel of mounts.get(sessionId) || []) panel.open() } },
        }), 'bestpractice: /sessions view action')

        function Board({ id, t }) {
          const [view, setView] = React.useState({ ...empty, state: 'loading' })
          const [open, setOpen] = React.useState(false)
          const feed = React.useRef(null)
          const region = React.useId()
          React.useEffect(() => {
            const reader = watchBoard(id, ctx.uiConversation.binding(id).openTurn, setView)
            feed.current = reader
            const panel = { allowed: reader.allowed, open() {
              if (reader.allowed()) { setOpen(true); void reader.refresh() }
            } }
            const panels = mounts.get(id) || new Set()
            panels.add(panel)
            mounts.set(id, panels)
            return () => {
              reader.dispose(); feed.current = null; panels.delete(panel)
              if (!panels.size) mounts.delete(id)
            }
          }, [id])
          const face = presentation(view, open, t)
          if (!face) return null
          return h('section', { 'aria-label': t('sessions'), style: {
            minWidth: 0, fontSize: '0.85em', color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere',
          } }, h('button', {
            type: 'button', 'aria-expanded': open, 'aria-controls': region, title: t('description'),
            onClick() { if (!open) void feed.current?.refresh(); setOpen(!open) },
            style: { font: 'inherit', color: 'inherit', background: 'none', border: 0, textAlign: 'start', cursor: 'pointer', padding: '4px 0' },
          }, h('span', { 'aria-hidden': true }, open ? '▾ ' : '▸ '), face.summary),
          face.retry ? h('button', { type: 'button', onClick: () => void feed.current?.refresh(),
            style: { marginInlineStart: '0.5em', color: 'inherit', font: 'inherit' } }, t('retry')) : null,
          h('div', { id: region, hidden: !open, style: { maxHeight: 'min(28vh, 16rem)', overflowY: 'auto' } },
            face.detail ? h('div', { role: 'status' }, face.detail) : null,
            view.rows.length ? h('ul', { style: { margin: '0 0 4px', paddingInlineStart: '1.4em' } },
              ...view.rows.map((row, i) => h('li', { key: i }, row))) : null))
        }
        function BoardDock({ sessionId, useSession, t }) {
          const ordinary = useSession(s => !s.subagent && !s.removed)
          return ordinary ? h(Board, { key: sessionId, id: sessionId, t }) : null
        }
        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: ns, locale: ns, order: 5 }, BoardDock))
      },
    }
  },
})
