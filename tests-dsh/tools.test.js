import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { installTools } from '../dsh/tools.js'
import { normalizeTool } from '../dsh/tool-names.js'
import { dialogAnswer } from '../dsh/tool-results.js'

const answer = o => ({ code: 0, stdout: JSON.stringify(o), stderr: '' })
const silent = answer({ continue: true, suppressOutput: true })
const verdict = (decision, reason = '') => answer({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } })
const accept = () => Promise.resolve({ kind: 'accept' }), allow = () => Promise.resolve({ kind: 'allow' })
const success = (value, content = 'rendered') => ({ isError: false, value, content: [{ type: 'text', text: content }] })
function shell(more = {}) {
  const value = { kind: 'foreground', signal: null, exitCode: 0, timedOut: false, aborted: false, stdout: { text: 'x'.repeat(6000), truncated: false }, stderr: { text: '', truncated: false }, ...more }
  return success(value, value.stdout.text)
}
function harness(respond = () => undefined, defs = []) {
  const events = {}, calls = [], messages = [], agent = { session: { id: 'live' }, inject: m => messages.push(m), followup: m => messages.push(m) }
  let guard, id = 0
  const ctx = { on(name, fn) { events[name] = fn }, tools: {
    get: name => defs.find(d => d.name === name), definitions: () => defs, executable: name => defs.find(d => d.name === name), guard(fn) { guard = fn },
  } }
  const bridge = { identity: () => ({ cwd: '/session/tree', session_id: 'live' }),
    async payload(a, extra) { assert.equal(a, agent); return { cwd: '/session/tree', session_id: 'live', transcript_path: '/real/log', ...extra } },
    async run(script, p, opts) { calls.push({ script, p, opts }); return (await respond(script, p, opts)) ?? (script === 'claude-bp-mod' ? answer({}) : silent) },
  }
  installTools(ctx, bridge)
  const exec = (name, args = {}) => ({ name, arguments: Object.freeze(args), signal: new AbortController().signal, callId: `call-${++id}`, agent })
  return { calls, messages, exec, agent, guard, pre: (e, n = allow) => events['tools/pre-execute'](e, n),
    post: (e, r, n = accept) => events['tools/post-execute'](e, r, n), dispatch: (e, n) => events['tools/execute'](e, n),
    result: (e, r) => events['tools/result'](e, r), unload: events.dispose }
}

test('legacy allow/silence never grants: native ask/deny and monotonic guard survive short circuits', async () => {
  const h = harness(() => verdict('allow'))
  const e = h.exec('write', { file_path: 'a', content: 'x', cwd: '/forged', session_id: 'forged' })
  const ask = { kind: 'ask', reason: 'native policy' }
  assert.ok(h.guard(e)); assert.equal(await h.pre(e, () => ask), ask); assert.equal(h.guard(e), undefined)
  const { p, opts } = h.calls[0]; assert.equal(p.cwd, '/session/tree'); assert.equal(p.session_id, 'live'); assert.equal(p.tool_use_id, e.callId)
  assert.equal(p.hook_event_name, 'PreToolUse'); assert.equal(p.tool_input.cwd, undefined); assert.equal(opts.timeout, 15000)
  const other = h.exec('write'); const denial = { kind: 'deny', reason: 'elsewhere' }
  assert.equal(await h.pre(other, () => denial), denial); assert.ok(h.guard(other)); assert.equal(h.calls.length, 1)
  assert.deepEqual(await h.pre(h.exec('unknown')), { kind: 'allow' }); assert.equal(h.calls.length, 1)
})

test('malformed responses, unexpected permission grants, failure and timeout all fail closed', async () => {
  for (const r of [{ code: 0, stdout: '' }, answer({}), answer({ continue: false, stopReason: 'stop' }), verdict('deny','explicit'), verdict('unknown'),
    answer({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: {} } }), { code: 1 }, { code: 2, stderr: 'hard block' }, new Error('timeout')]) {
    const h = harness(() => { if (r instanceof Error) throw r; return r })
    const e = h.exec('edit'); const got = await h.pre(e); assert.equal(got.kind, 'deny'); assert.ok(h.guard(e))
  }
  const h = harness(); const e = h.exec('bash'); e.signal = AbortSignal.abort()
  assert.equal((await h.pre(e)).kind, 'cancel'); assert.equal(h.calls.length, 0)
})

test('canonical native names, explicit fork, DSH schedule edits and nested credentials', () => {
  assert.equal(normalizeTool('subagent', { name: 'fork', subagent_type: '../forged' }).input.subagent_type, '')
  assert.equal(normalizeTool('subagent_fork', {}).input.subagent_type, 'fork')
  assert.deepEqual(normalizeTool('str_replace_editor', { command: 'create', path: '/a', file_text: 'x' }), { name: 'Write', input: { file_path: '/a', content: 'x' } })
  assert.equal(normalizeTool('schedule_edit', { action: 'pause' }).name, 'schedule_edit')
  assert.equal(normalizeTool('schedule_edit', { action: 'update', prompt: 'a' }).name, 'CronCreate')
  assert.equal(normalizeTool('web_search', { queries: ['a','b'], query: 'forged' }).input.query, 'a\nb')
})

test('covers the shipped settings matcher for structured MCP operations, no wide suffix match', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugin/hooks/hooks.json', import.meta.url)))
  const matcher = new RegExp(manifest.hooks.PreToolUse[0].matcher), h = harness()
  for (const name of ['mcp__fs__edit_file','mcp__x__rename_symbol','mcp__x__safe_delete_symbol','mcp__github__enable_pr_auto_merge','mcp__x__pull_request_read','mcp__exa__web_search_advanced_exa','mcp__fs__read_file','not_mcp_tool']) {
    const before = h.calls.length; await h.pre(h.exec(name)); assert.equal(h.calls.some((c,i) => i >= before && c.script === 'pre-tool'), matcher.test(name))
  }
})

test('unrepresentable writes denied only in enforcing repo, persistent Bash is not assumed fresh', async () => {
  for (const enforcing of [false,true]) {
    const h = harness(() => answer({ enabled: true, enforcing }), [{ name: 'bash', output: { schema: { type: 'string' } }, parameters: { properties: { command: { description: 'The bash command to run. Relative path is preferred in the command.' } } } }])
    for (const name of ['pwsh','apply_patch','terminal_send','bash']) assert.equal((await h.pre(h.exec(name))).kind, enforcing ? 'deny' : 'allow')
  }
})

test('stock workflow (also renamed) cannot fan out unchecked; run_code stays available', async () => {
  for (const enforcing of [true, false]) {
    const h = harness(() => answer({ enforcing }), [{ name:'bulk', description:'Run a JavaScript workflow script that orchestrates subagents at scale.' }])
    for (const name of ['workflow', 'bulk']) {
      const e = h.exec(name); assert.ok(h.guard(e)); assert.equal((await h.pre(e)).kind, enforcing ? 'deny' : 'allow')
      assert.equal(Boolean(h.guard(e)), enforcing)
    }
    const ptc = h.exec('run_code'); assert.equal(h.guard(ptc), undefined); assert.equal((await h.pre(ptc)).kind,'allow')
  }
})

test('refused role route does not consume a legacy spawn slot', async () => {
  const h = harness((s,p,o) => o.args?.[0] === 'settings' ? answer({ subagent_min_model:'opus' }) : undefined)
  const args = { name:'web-researcher', agent_preset:'bp-planner', provider:'p', model:'claude-sonnet-5' }
  assert.equal((await h.pre(h.exec('bestpractice_agent',args))).kind,'deny'); assert.ok(!h.calls.some(c => c.script === 'pre-tool'))
  const other = { ...args, model:'authorized-non-claude-route' }
  assert.equal((await h.pre(h.exec('bestpractice_agent',other))).kind,'allow'); assert.equal(h.calls.at(-1).p.tool_input.subagent_type,'bestpractice:planner')
  assert.equal(h.calls.at(-1).p.tool_input.model,other.model)
})

test('DSH foreground success is stricter than !isError: no bogus PR updates, digest, or sandbox denial from text', async () => {
  const h = harness((s, p, o) => o.args?.[0] === 'digest' ? answer({ stdout: 'digest' }) : undefined)
  const e = h.exec('bash', { command: 'gh pr create', workdir: 'x/../feature' }); await h.pre(e)
  assert.equal(h.calls[0].p.cwd, '/session/tree/x/../feature')
  for (const facts of [{ kind:'background' }, { kind:'promoted' }, { exitCode:1 }, { timedOut:true }, { stopped:'by owner' }, { aborted: true }, { signal:'SIGINT' }, { sandbox:{runnerFailed:true} }]) {
    const r = shell(facts); await h.result(e, r); assert.deepEqual(await h.post(e, r), { kind: 'accept' })
  }
  assert.equal(h.calls.length,1)
  const ok = shell(); await h.result(e, ok); assert.equal(h.calls.at(-1).script,'pr-opened'); assert.equal(h.calls.at(-1).p.tool_use_id,e.callId)
  assert.deepEqual((await h.post(e, ok)).content, [{ type:'text',text:'digest' }]); assert.equal(ok.value.stdout.text.length, 6000)
  const downstream = { kind: 'accept', content: [{ type:'text', text:'redacted' }] }
  assert.equal(await h.post(e, ok, () => downstream),downstream)
  const spill = shell({ stdout: { text:'tail',truncated:true,spillPath:'/some/path' } }); assert.equal((await h.post(e,spill)).content, undefined)
  const base = h.calls.length
  await h.result(e, { isError:true, error:{ message:'Permission denied [sandbox: fake]' } }); assert.equal(h.calls.length,base)
  for (const r of [shell({ sandbox:{ mode:'read-only',denied:true } }), { isError:true,error:{info:{name:'ApprovalError',code:'APPROVAL_REJECTED'}} }]) {
    await h.result(e,r); assert.equal(h.calls.at(-1).script,'permission-denied')
  }
  assert.equal(h.calls.filter(c => c.script === 'permission-denied').length,2)
})

test('real dialog canonical answers only: no grants from skipped, pending, malformed or model fields', async () => {
  const input = { questions:[{id:'x',question:'Ready?',options:[{label:'+merge'}, {label:'Show then +merge'}]}] }
  assert.equal(dialogAnswer(input, { pending:true, message:'+merge' }),null)
  for (const answers of [[],[{id:'x',selected:[]}],[{id:'x',selected:['not offered']}],[{id:'other',selected:['+merge']}], [{id:'x',selected:[]},{id:'x',custom:'+merge',selected:[]} ]]) assert.equal(dialogAnswer(input,{answers}),null)
  assert.equal(dialogAnswer({questions:[...input.questions, input.questions[0]]}, { answers:[{ id:'x',selected:['+merge'] }] }),null)
  const h = harness(); const e = h.exec('ask_user_question',input), r = success({ answers:[{id:'x',selected:['+merge']}] }, 'wrong')
  await h.result(e,r); assert.equal(h.calls.length,0)
  await h.pre(e); await h.result(e,success({pending:true})); assert.equal(h.calls.length,1)
  await h.result(e,r); assert.equal(h.calls[1].script,'pr-opened'); assert.deepEqual(h.calls[1].p.tool_response,{dsh_answer_observed:true}); assert.equal(h.calls[1].p.tool_use_id,e.callId)
  assert.match(h.messages[0].content[0].text,/directly in their chat/); assert.notEqual(h.messages[0].source.kind,'user')
})

test('successful edit linter gets canonical path and bounded hunks, preserves other context',async () => {
  const h = harness(s => s === 'pr-opened' ? answer({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'note'}}) : undefined)
  const e = h.exec('edit',{ file_path:'a.py', old_string:'x',new_string:'X',replace_all:true }); await h.pre(e)
  const d = await h.post(e,success({path:'/abs/a.py',before:'a\nx\nb\nx',after:'a\nX\nb\nX'}), () => ({ kind:'accept',additionalContexts:['already'] }))
  assert.equal(d.additionalContexts[0],'already'); assert.notEqual(d.additionalContexts[1].source.kind,'user')
  assert.deepEqual(h.calls[1].p.tool_response,{ filePath:'/abs/a.py',type:'update',structuredPatch:[{newStart:2,newLines:1},{newStart:4,newLines:1}] }); assert.equal(h.calls[1].p.tool_input.file_path,'/abs/a.py')
})

test('on-dispatch review uses ms, wakes only on findings and never impersonates human',async () => {
  const h = harness(s => s === 'review-commit' ? {code:2,stderr:'two findings'} : undefined)
  const e = h.exec('bash',{ command:'git commit -m OK' }); await h.pre(e); assert.equal(h.calls.length,1)
  assert.equal(await h.dispatch(e,async () => 'actual result'),'actual result'); await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.calls[1].script,'review-commit'); assert.equal(h.calls[1].opts.timeout,300000); assert.equal(h.messages.length,1); assert.notEqual(h.messages[0].source.kind,'user')
})

test('route uses available scoped tools and never mutates frozen input; provider errors count but our deny does not', async () => {
  const par = 'mcp__parallel__web_search', exa = 'mcp__exa__web_search_exa'
  const h = harness((s,p,o) => o.args?.[0] === 'settings' ? answer({route_search:true}) : undefined,[{name:par},{name:exa}])
  const e = h.exec('web_search',{queries:['q']}); assert.match((await h.pre(e)).reason,/parallel/)
  const p = h.exec(par,{ objective:'q' }); await h.result(p,{isError:true,error:{info:{code:'BESTPRACTICE_DENIED'}}}); assert.match((await h.pre(h.exec(exa))).reason,/parallel/)
  await h.pre(p); await h.result(p,{isError:true,error:{info:{code:'GUARD_DENIED'}}}); assert.match((await h.pre(e)).reason,/parallel/)
  await h.dispatch(p, async () => {}); await h.result(p,{isError:true,error:{message:'rate limited'}}); assert.match((await h.pre(e)).reason,/exa/)
  const x = h.exec(exa); await h.pre(x); await h.dispatch(x, async () => {}); await h.result(x,success({})); assert.equal((await h.pre(e)).kind,'allow')
})

test('native module reports the file actually read, skill, and roster without replacing canonical values',async () => {
  const h = harness((s,p,o) => o.args?.[0] === 'roster' ? answer({text:'session board'}) : undefined)
  await h.result(h.exec('read',{file_path:'wrong'}),success({path:'/repo/.claude/rules/x.md'})); assert.equal(h.calls[0].opts.args[0],'rules-loaded'); assert.equal(h.calls[0].p.path,'/repo/.claude/rules/x.md')
  await h.result(h.exec('read'),success({path:'/repo/skills/a/SKILL.md'})); assert.equal(h.calls[1].opts.args[0],'skill-read')
  await h.result(h.exec('skill'),success({name:'test-skill',provider:'local',resourceBase:{kind:'directory',path:'/repo/skills/test-skill'}})); assert.equal(h.calls[2].p.skill,'test-skill')
  const r = await h.post(h.exec('list_agents'),success([],'raw roster')); assert.equal(r.content.map(b => b.text).join('\n'),'raw roster\nsession board')
})
