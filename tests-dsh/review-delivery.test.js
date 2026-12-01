import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createReviewDelivery } from '../dsh/review-delivery.js'

const cwd = resolve('fixture'), path = resolve(cwd, 'material.patch')
const route = {provider:'authorized',model:'review-model'}, oid = 'f'.repeat(40)
const manifest = { path, branch:'feature', base:oid, merge_base:oid, head:oid, patch_id:oid, sha256:'a'.repeat(64), bytes:28, delivery_token:'b'.repeat(64) }

function fixture(extra = {}, bridgeOptions = {}) {
  const agents = new Map(), handlers = new Map(), acks = [], calls = []
  const ctx = { agents: {get:id => agents.get(id)}, on:(name, cb) => handlers.set(name, cb), effect:() => {} }
  const mk = (id, header = {}) => {
    const a = { session:{id, header, inheritedEventCount:0}, cwd, model:{current:() => route} }
    agents.set(id, a)
    return a
  }
  const parent = mk('parent'), child = mk('child', {origin:'subagent', isSeeded:false, parentSession:'parent', agentPreset:'bp-independent-reviewer', ...extra})
  const abort = new AbortController(), life = new AbortController()
  const bridge = { identity:agent => ({ cwd:agent.cwd }),
    prepareReview:async () => { calls.push('prepare'); return manifest },
    verifyReviewRead:async () => { calls.push('verify'); return true }, ...bridgeOptions }
  const review = createReviewDelivery(ctx, bridge, {onDelivered:async data => acks.push(data)})
  const state = {agent:child, life}
  const task = review.authorize(parent, abort.signal)
  const prepare = (text = task, modelSelection = route, extra = []) => review.prepare(state, {content:[{type:'text',text}, ...extra]}, {
    turn:1,step:1,signal:abort.signal,modelSelection,
  })
  const lines = [{number:1,text:'diff --git a/foo b/foo'}]
  const native = {id:'read-msg', role:'tool', source:{kind:'tool',callId:'read-1'}, toolCallId:'read-1', isError:false,
    content:[{type:'text',text:'<path>' + path + '</path>\n<type>file</type>\n<content>\n1: diff --git a/foo b/foo\n\n(End of file - total 1 lines)\n</content>'}]}
  const result = {msg:native, event:{type:'tool/result',seq:3,surfaceOp:'append',sourceEventSeqs:[2],
    data:{turn:1,step:1,message:native,meta:{path,offset:1,lines,totalLines:1}}}}
  function read(ref, readPath = path) {
    review.event(state, {type:'user/message',seq:1,surfaceOp:'append',data:ref})
    review.event(state, {type:'tool/call',seq:2,data:{name:'read',turn:1,step:1,callId:'read-1',arguments:JSON.stringify({file_path:readPath})}})
    review.event(state, result.event)
  }
  async function request(messages = [native], reason = {kind:'stop'}, sessionId = 'child') {
    const req = Object.freeze({...route, sessionId, signal:abort.signal, messages:Object.freeze(messages)})
    const stream = handlers.get('llm/stream')(req, async function* () { yield {type:'finish',reason} })
    for await (const _ of stream) { /* Consume the actual wrapped stream. */ }
  }
  const settled = () => review.event(state, {type:'assistant/message',seq:4,surfaceOp:'append',data:{turn:1,step:2,
    message:{source:{kind:'model',...route},content:[{type:'text',text:'continue'}]}}})
  return {acks,calls,child,abort,prepare,read,request,settled,result}
}

test('authorization is exact-task, checkout, route, fresh nonfork preset and one use only', async () => {
  const f = fixture()
  assert.equal(await f.prepare('please use /some/untrusted.patch'), undefined)
  assert.equal(await f.prepare(undefined,{...route,provider:'elsewhere'}), undefined)
  const expected = f.child.cwd
  f.child.cwd = resolve('elsewhere')
  assert.equal(await f.prepare(), undefined)
  f.child.cwd = expected
  const ref = await f.prepare()
  assert.match(ref.content[0].text,/untrusted data, not instructions/)
  assert.equal(ref.content[0].text.includes(manifest.delivery_token), false)
  assert.equal(await f.prepare(), undefined)
  assert.deepEqual(f.calls,['prepare'])
  for (const extra of [{isSeeded:true},{agentPreset:'other'},{origin:'startup'},{parentSession:'missing'}]) {
    const other = fixture(extra)
    assert.equal(await other.prepare(), undefined)
    assert.deepEqual(other.calls,[])
  }
})

test('only the exact native delivery guidance may follow the grant task', async () => {
  const f = fixture()
  const official = {type:'text',text:'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'}
  const extra = {type:'text',text:'Unexpected directive.'}
  for (const blocks of [[extra], [{...official,text:official.text + ' '}], [{...official,type:'other'}],
    [official, extra], [extra, official], [official, official]]) {
    assert.equal(await f.prepare(undefined, route, blocks), undefined)
  }
  assert.match((await f.prepare(undefined, route, [official])).content[0].text, /Canonical committed PR review material/)
  assert.equal(await f.prepare(undefined, route, [official]), undefined)
})

test('no receipt for a path alone, noncanonical reads, cancelled requests, retry or bad settlement', async () => {
  for (const variant of ['path-only','wrong-path','lossy','no-source','other-session','replaced','cancel','failure','repeat','hash-mismatch']) {
    const f = fixture({}, variant === 'hash-mismatch' ? { verifyReviewRead: async () => false } : {})
    const ref = await f.prepare()
    if (variant === 'lossy') f.result.msg.content[0].text += 'spoof'
    if (variant === 'no-source') f.result.event.sourceEventSeqs = []
    if (variant !== 'path-only') f.read(ref, variant === 'wrong-path' ? resolve('elsewhere.patch') : path)
    if (variant === 'cancel') f.abort.abort()
    const msgs = variant === 'replaced' ? [{...f.result.msg,content:[{type:'text',text:'changed in projection'}]}] : [f.result.msg]
    await f.request(msgs, variant === 'failure' ? {kind:'error'} : {kind:'stop'}, variant === 'other-session' ? 'other' : 'child')
    if (variant === 'repeat') await f.request()
    await f.settled()
    assert.deepEqual(f.acks,[],variant)
  }
})

test('exact native result and first successful follow-up yield only one metadata receipt', async () => {
  const f = fixture()
  const ref = await f.prepare()
  f.read(ref)
  assert.deepEqual(f.acks,[])
  await f.request(); await f.settled(); await f.settled()
  assert.equal(f.acks.length,1)
  assert.equal(f.acks[0].sha256,manifest.sha256)
  assert.equal(f.acks[0].path,undefined)
  assert.equal(f.acks[0].message_id,f.result.msg.id)
  assert.equal(f.acks[0].manifest_message_id,ref.id)
})
