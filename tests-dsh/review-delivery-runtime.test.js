import { test } from 'node:test'
import { execFileSync } from 'node:child_process'

async function check(persistent) {
  const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
  const { randomUUID, createHash } = require('node:crypto')
  const req = require('node:module').createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const mod = n => req('@deepseek-ai/dsh-' + n)
  const { Context, Service } = req('@deepseek-ai/cordis')
  const { LlmAdapter, isAgentLoopRequest } = mod('llm')
  const { createReviewDelivery } = require('./dsh/review-delivery.js')
  const { installLifecycle } = require('./dsh/lifecycle.js')
  const { createBridge } = require('./dsh/bridge.js')
  const { persistedReviewReceiver } = require('./dsh/review-history.js')
  const { execFileSync, spawnSync } = require('node:child_process')
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'bp-review-'))
  const dir = path.join(temp, 'repo')
  fs.mkdirSync(dir)
  const root = new Context()
  try {
    const env = { PATH:process.env.PATH, HOME:dir, GIT_CONFIG_GLOBAL:path.join(dir, 'none'), GIT_CONFIG_NOSYSTEM:'1' }
    const git = (...args) => execFileSync('git', args, {cwd:dir, env, stdio:'pipe', timeout:5000})
    git('init', '-q', '-b', 'main')
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'seed', '--allow-empty')
    git('switch', '-qc', 'feature')
    fs.writeFileSync(path.join(dir, 'demo'), 'révision'.repeat(10).concat('\n').repeat(4200) + 'final tail marker\n')
    git('add', '--', 'demo')
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'change')
    let manifest, totalLines
    const confined = []
    for (const name of ['system-prompt', 'tools', 'tool-executor-native', 'session', 'session-projection', 'llm', 'agent', 'agent-loop', 'fs-local', 'working-directory', 'tool-fs', 'subagent', 'subagent-spawn-in-process']) {
      const plugin = mod(name)
      const config = name === 'agent-loop' ? {agents:[]} : name === 'tool-fs' ? {read:true, write:false, edit:false, applyPatch:false, readImage:false} : {}
      await root.plugin(plugin.default ?? plugin, config)
    }
    class FixturePreset extends Service {
      constructor(ctx) { super(ctx, 'agentPresets') }
      async mount(_ctx, preset) { assert.equal(preset, 'bp-independent-reviewer') }
    }
    await root.plugin(FixturePreset)
    if (persistent) {
      const pkg = mod('session-persistence-jsonl')
      await root.plugin(pkg, pkg.Config({root:path.join(temp, 'history'),compression:'zstd'}))
      await root.plugin(mod('tool-subagent'), {provider:'spawn',toolName:'bestpractice_agent',agentPreset:'bp-independent-reviewer',
        allowedAgentPresets:['bp-independent-reviewer']})
    }
    const opts = {provider:'local-review-fixture', model:'offline'}
    const finished = Promise.withResolvers(), observed = [], native = []
    let parentId
    class OfflineAdapter extends LlmAdapter {
      async *stream(req) {
        assert.ok(isAgentLoopRequest(req))
        if (req.sessionId === parentId) {
          yield {type:'text-delta', index:0, text:'fixture received the child result'}
          yield {type:'finish', reason:{kind:'stop'}}
          return
        }
        observed.push(req)
        const position = observed.length
        if (position === 1 || position === 2) {
          const taskMessage = req.messages.find(m => m.source.kind === 'user' && m.content[0]?.text === task)
          assert.equal(taskMessage.content.length, persistent ? 2 : 1)
          assert.equal(req.messages.some(m => m.source.kind === 'deepseek-bestpractice' && m.source.hook === 'ReviewMaterial'), true, 'native task did not receive ReviewMaterial')
          assert.equal(JSON.stringify(req.messages).includes(manifest.delivery_token), false)
          const args = position === 1 ? {file_path:manifest.path, offset:1, limit:2} : {file_path:manifest.path, offset:totalLines, limit:1}
          if (position === 2) assert.ok(req.messages.some(m => m.role === 'tool' && m.content[0].text.includes('1: diff --git a/demo b/demo')))
          yield {type:'tool-call-delta', index:0, id:'read-' + position, name:'read', argumentsDelta:JSON.stringify(args)}
          yield {type:'finish', reason:{kind:'tool-calls'}}
        } else {
          assert.ok(req.messages.some(m => m.role === 'tool' && m.content[0].text.includes(totalLines + ': +final tail marker')))
          yield {type:'text-delta', index:0, text:'fixture completed'}
          yield {type:'finish', reason:{kind:'stop'}}
        }
      }
    }
    root.llm.registerAdapter([opts.provider], new OfflineAdapter())
    const acks = [], work = [], recorded = []
    const identity = agent => ({ cwd:root.workingDirectory.get(agent.session), session_id:agent.session.id })
    const run = async () => ({code:0, stdout:'{}'})
    // Isolated process provider: require the exact child policy/argv, then run
    // real Python/Git in the disposable fixture without starting an OS sandbox.
    const processBridge = createBridge({workingDirectory: root.workingDirectory,
      sandboxPolicy:{resolve:({session}) => { confined.push(session); return {mode:'workspace-write'} }},
      sandbox:{confine:argv => ({argv:['fixture-confined',...argv]})},
      subprocess:{resolveExecutable:async () => 'python3', spawn(spec) {
        assert.equal(spec.argv[0], 'fixture-confined')
        assert.equal(spec.stdio.stdout.maxBytes, 256 * 1024)
        const p = spawnSync(spec.argv[1], spec.argv.slice(2), {cwd:spec.cwd, env:{...env,...spec.env},
          input:spec.stdio.stdin.data, encoding:'utf8', timeout:8000})
        if (p.error) throw p.error
        const collected = text => ({readFrom:() => ({text,lossy:false})})
        return {done:Promise.resolve({exitCode:p.status}), collected:{stdout:collected(p.stdout),stderr:collected(p.stderr)}}
      }},
    }, {dispose() {}})
    const bridge = { ...processBridge, identity, run, payload:async (a, extra) => ({...identity(a), ...extra}),
      async prepareReview(...args) {
        manifest = await processBridge.prepareReview(...args)
        assert.ok(manifest.bytes > 376 * 1024)
        const raw = fs.readFileSync(manifest.path)
        assert.equal(manifest.bytes, raw.length)
        assert.equal(manifest.sha256, createHash('sha256').update(raw).digest('hex'))
        totalLines = raw.toString('utf8').split('\n').length - 1
        return manifest
      },
    }
    const policy = { resolve:() => ({mode:'workspace-write',workspaceRoot:dir}) }
    const receiver = persistedReviewReceiver({sessions:root.sessions, sessionPersistence:persistent ? root.sessionPersistence : undefined, sandboxPolicy:policy}, bridge)
    let review
    await root.plugin({inject:['agents'], apply(ctx) {
      review = createReviewDelivery(ctx, bridge, {onDelivered: async (receipt, proof) => {
        acks.push(receipt)
        try { recorded.push(await receiver(receipt, proof)) } catch (error) { recorded.push(error.message) }
      }})
      installLifecycle(ctx, bridge, undefined, { ...review, event(...args) { const p = review.event(...args); if (p) work.push(p) } })
    }})
    const parent = await root.agents.create({sessionId:randomUUID(), meta:{cwd:dir}, agentOptions:opts})
    parentId = parent.agent.session.id
    const task = review.authorize(parent.agent, new AbortController().signal)
    assert.ok(task)
    const reservedId = randomUUID()
    let childSession
    root.on('session/event', (session, event) => {
      if (session.header.parentSession !== parentId) return
      childSession = session
      if (event.type === 'tool/result') native.push(event)
      if (event.type === 'turn/end') finished.resolve(event.data.reason)
    })
    const signal = AbortSignal.timeout(10_000)
    if (persistent) {
      const { results } = await root.tools.execute({agent:parent.agent, signal, calls:[{type:'tool-call',
        id:randomUUID(), name:'bestpractice_agent', arguments:JSON.stringify({
          description:'Offline proof', prompt:task, agent_preset:'bp-independent-reviewer',
        })}]})
      assert.equal(results[0].result.isError, false, JSON.stringify(results[0].result))
      assert.equal(results[0].result.meta?.kind, 'activation')
    } else {
      await root.subagents.startActivation({parent:parent.agent,provider:'spawn',childId:reservedId,label:'Offline proof',
        agentPreset:'bp-independent-reviewer',prompt:[{type:'text',text:task}],delivery:'caller',signal})
    }
    const timeout = setTimeout(() => finished.reject(new Error('isolated DSH loop did not finish')), 7000)
    let reason
    try { reason = await finished.promise } finally { clearTimeout(timeout) }
    assert.equal(reason.kind, 'completed', JSON.stringify(reason))
    await Promise.all(work)
    assert.equal(observed.length, 3)
    assert.equal(native.length, 2)
    assert.equal(acks.length, 1)
    assert.deepEqual(recorded, [persistent])
    if (persistent) assert.match((await root.sessionPersistence.stat(childSession.id)).location.path, /\.jsonl\.zstd$/)
    assert.deepEqual(confined, Array(persistent ? 3 : 2).fill(childSession))
    const reviewed = spawnSync('python3', ['-I','-S','-B','-X','utf8','-c',
      'import sys,json; sys.path.insert(0,sys.argv[1]); from claude_bestpractice import gitctx,mergecheck; ctx=gitctx.resolve("."); print(json.dumps(mergecheck._reviewed(ctx,ctx.branch)))',
      path.resolve('plugin/lib')], {cwd:dir,env,encoding:'utf8',timeout:5000})
    assert.equal(reviewed.status, 0, reviewed.stderr)
    assert.deepEqual(JSON.parse(reviewed.stdout), persistent ? [manifest.patch_id] : [])
    assert.equal(acks[0].sha256, manifest.sha256)
    assert.equal(acks[0].message_id, native[0].data.message.id)
    assert.equal(acks[0].last_line, 2)
    assert.equal(acks[0].path, undefined)

    // A long line cannot be represented by DSH's native reader. Refuse the
    // manifest instead of delivering a snapshot the reviewer cannot finish.
    fs.appendFileSync(path.join(dir, 'demo'), '🙂'.repeat(1001) + '\n')
    git('add', '--', 'demo')
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'overlong line')
    assert.equal(await processBridge.prepareReview({session:childSession}, {signal:AbortSignal.timeout(5000),expectedCwd:dir,parentSessionId:parent.agent.session.id}), undefined)
    await processBridge.dispose()
  } finally { await root.fiber.dispose(); fs.rmSync(temp, {recursive:true,force:true}) }
}

for (const persistent of [true,false]) test('installed DSH: native read and large patch tail ' +
    (persistent ? 'record via native zstd history' : 'do not record without durable history') + ' (offline)', {
  skip: !process.env.DSH_NODE_EXECUTABLE || !process.env.DSH_INSTALL_DIR,
}, () => {
  execFileSync(process.env.DSH_NODE_EXECUTABLE, ['-e', '(' + check + ')(' + persistent + ').catch(e=>{console.error(e);process.exitCode=1})'], {
    cwd:new URL('../',import.meta.url), env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}, stdio:'inherit',timeout:15000,
  })
})
