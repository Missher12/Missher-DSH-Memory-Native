import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CapturePipeline } from '../host/capture.js'
import { MemoryStore } from '../host/store.js'
import { MemoryIndex } from '../host/search.js'
import { resolveConfig } from '../host/config.js'
import { readCaptureTasks, updateCaptureTask, claimCaptureTask } from '../host/capture-journal.js'

const fact = '这个仓库统一使用 pnpm 管理依赖。'
const output = JSON.stringify({complete:true, memories:[{op:'ADD',kind:'fact',scope:'project',content:fact,confidence:0.98}]})
function setup(t) {
  const root = mkdtempSync(join(tmpdir(),'capture-self-repair-'))
  const clock = () => now
  let now = Date.now(), pipeline, enabled = false
  const store = new MemoryStore({root,clock}).open()
  const index = new MemoryIndex().rebuild([])
  const session = {id:'source-session',header:{cwd:'/tmp/retry'},requestHeader:()=>({config:{provider:'qa',model:'old'}})}
  const calls = [], attempts = [], fixtures = []
  const f = {root, store, calls, attempts, fixtures, route:{provider:'qa',model:'fixed'}, allowed:true}
  const llm = {
    async resolveModelInfo(provider,model) {
      attempts.push(model)
      await f.beforeResolve?.()
      if (f.unavailable || f.invalid && model==='old') throw Object.assign(new Error(),{code:'UNKNOWN_MODEL'})
      return {provider,id:model}
    },
    async *stream(o) {
      calls.push(o.model)
      const response = fixtures.shift() ?? output
      if (typeof response === 'string') {
        yield {type:'text-delta',text:response}
        yield {type:'finish',reason:{kind:'stop'}}
      } else yield {type:'finish',reason:response}
    },
  }
  const config = () => resolveConfig({capture:{minTurnChars:0,autoRetry:enabled},extraction:f.pinned})
  const create = () => new CapturePipeline({store,index,clock,config:config(),canWrite:()=>f.allowed,
    ctx:{get:id=>id==='llm'?llm:{currentSelection:()=>f.route}}})
  f.set = value => {enabled=value;pipeline.setConfig(config())}
  f.advance = (ms=3_601_000) => {now+=ms}
  f.rows = () => readCaptureTasks(root)
  f.patch = patch => updateCaptureTask(root,f.rows().at(-1).id,patch)
  f.panel = () => pipeline.status().tasks.at(-1)
  f.resume = () => pipeline.resume()
  f.restart = () => {pipeline?.dispose();pipeline=create()}
  f.feed = async (id='msg-1') => {
    pipeline.observe(session,{type:'user/message',data:{id,role:'user',source:{kind:'user'},content:[{type:'text',text:fact}]}})
    pipeline.observe(session,{type:'turn/end',data:{reason:{kind:'completed'}}})
    await pipeline.flush()
  }
  f.retry = async () => {
    const task = f.panel()
    assert.equal(pipeline.retry(task.id,{expectedRevision:task.revision,confirmUnknown:true}).ok,true)
    await pipeline.flush()
  }
  f.restart()
  t.after(()=>{pipeline.dispose();rmSync(root,{recursive:true,force:true})})
  return f
}
const unknown = {kind:'error',failure:{code:'UNKNOWN_MODEL'}}
const missing = {kind:'error',failure:{code:'PI_AI_ERROR',status:404}}
for (const error of [unknown, missing]) test('stale manual retry uses a verified replacement for '+error.failure.code,async t=>{
  const f=setup(t)
  f.fixtures.push(error)
  await f.feed()
  f.invalid=true
  await f.retry()
  assert.deepEqual(f.calls,['old','fixed'])
  assert.equal(f.panel().status,'done')
})
test('no implicit charged repair, persisted backoff, no retry ceiling, one healthy write',async t=>{
  const f=setup(t)
  f.fixtures.push(unknown,...Array(15).fill(missing))
  await f.feed()
  f.advance()
  await f.resume()
  assert.equal(f.calls.length,1)
  f.invalid=true
  f.set(true)
  for(let i=1;i<=16;i++){
    await Promise.all([f.resume(),f.resume(),f.resume()])
    assert.equal(f.calls.length,i+1)
    if(i<16) {
      const due=f.panel().repairAt
      assert.ok(Number.isSafeInteger(due))
      f.restart()
      await f.resume()
      assert.equal(f.calls.length,i+1)
      assert.equal(f.panel().repairAt,due)
      f.advance()
    }
  }
  assert.equal(f.panel().status,'done')
  assert.equal(f.panel().attempts,17)
  assert.equal(f.store.listAll().length,1)
  f.advance();await f.resume()
  assert.equal(f.calls.length,17)
})
test('catalog down, different provider and task lock never leak a prompt or spend an attempt',async t=>{
  const f=setup(t)
  f.fixtures.push(unknown)
  await f.feed()
  f.invalid=true;f.unavailable=true;f.set(true)
  f.advance();await f.resume()
  assert.equal(f.panel().attempts,1)
  f.route={provider:'other',model:'new'};f.unavailable=false
  f.advance();await f.resume()
  assert.deepEqual(f.calls,['old'])
  f.route.provider='qa'
  const release=claimCaptureTask(f.root,f.panel().id)
  try {f.advance();await f.resume()} finally {release()}
  assert.equal(f.calls.length,1)
  f.advance();await f.resume()
  assert.deepEqual(f.calls,['old','new'])
})
test('stopped partial parents settle from the final child alone, no growing chain',async t=>{
  const f=setup(t)
  const partial='{"memories":[],"complete":false}'
  f.fixtures.push(...Array(8).fill(partial))
  await f.feed()
  const base=f.rows()
  assert.ok(base.length>1)
  f.set(true)
  for(let i=0;i<9;i++){f.advance();await f.resume()}
  assert.equal(f.calls.length,9)
  assert.ok(f.rows().length<=base.length+1)
  assert.ok(f.rows().every(r=>r.status==='done'))
  assert.equal(f.rows()[0].attempts,1)
  assert.equal(f.store.listAll().length,1)
})
for(const response of [{kind:'length'},'bad json',{kind:'error',failure:{code:'TRANSPORT'}}])
test('repair of '+JSON.stringify(response)+' survives restart and a pause',async t=>{
  const f=setup(t)
  f.fixtures.push(response)
  await f.feed();f.set(true);f.set(false)
  f.advance();f.restart();await f.resume()
  assert.equal(f.calls.length,1)
  f.set(true);await f.resume()
  assert.equal(f.calls.length,2)
  assert.ok(f.rows().every(r=>r.status==='done'))
})
for(const mode of ['revoked','one-shot','off-during-lookup','blocked-history','corrupt']) test('repair refusal '+mode,async t=>{
  const f=setup(t)
  f.fixtures.push(missing)
  await f.feed()
  if(mode==='revoked')f.patch({revokedOnRestore:true})
  if(mode==='one-shot')f.patch({singleRequest:true})
  if(mode==='off-during-lookup')f.beforeResolve=()=>f.set(false)
  if(mode==='blocked-history')f.allowed=false
  if(mode==='corrupt')appendFileSync(join(f.root,'capture','capture-tasks.jsonl'),'{bad\n')
  f.set(true);f.advance();await f.resume()
  assert.deepEqual(f.calls,['old'])
})
test('a saved receipt survives repeated local errors with paid repairs off',async t=>{
  const f=setup(t)
  const original=f.store.captureChecks.bind(f.store)
  let broken=true
  f.store.captureChecks=(...args)=>{if(broken)throw Object.assign(new Error(),{code:'ENOSPC'});return original(...args)}
  await f.feed()
  for(let i=0;i<8;i++){f.advance();await f.resume()}
  assert.equal(f.panel().status,'failed')
  broken=false
  f.advance();await f.resume()
  assert.equal(f.panel().status,'done')
  assert.equal(f.store.listAll().length,1)
  assert.equal(f.calls.length,1)
})
test('a busy task cannot starve unrelated repairs, and turning the policy off prevents new requests',async t=>{
  const f=setup(t)
  f.fixtures.push(missing,missing)
  await f.feed('one');await f.feed('two')
  f.set(true);f.advance()
  const release=claimCaptureTask(f.root,f.rows()[0].id)
  try {await f.resume()} finally {release()}
  assert.deepEqual(f.rows().map(t=>t.status),['unknown','done'])
  f.set(false);f.advance();await f.resume()
  assert.equal(f.calls.length,3)
  f.set(true);await f.resume()
  assert.deepEqual(f.rows().map(t=>t.status),['done','done'])
})

test('a terminal journal needs no further settlement passes and later work still runs', async t => {
  const f = setup(t)
  await f.feed()
  assert.equal(f.rows()[0].status, 'done')
  f.restart()
  const {default: fs} = await import('node:fs')
  const {syncBuiltinESMExports} = await import('node:module')
  const original = fs.readFileSync
  let reads = 0
  fs.readFileSync = function(file, ...rest) {
    if (String(file).endsWith('/capture-tasks.jsonl')) reads++
    return original.call(this, file, ...rest)
  }
  try {
    syncBuiltinESMExports()
    await f.resume()
  } finally {
    fs.readFileSync = original
    syncBuiltinESMExports()
  }
  assert.equal(reads, 1, 'a completed journal is checked once on each resume')
  assert.equal(f.calls.length, 1)
  await f.feed('msg-2')
  assert.equal(f.calls.length, 2)
})

test('a new task revision during intake invalidates the completed-journal shortcut', async t => {
  const f = setup(t)
  await f.feed()
  assert.equal(f.rows()[0].status, 'done')
  f.restart()
  const resuming = f.resume()
  const version = f.rows()[0].revision
  f.patch({ status: 'pending', callState: 'not-sent', resultText: undefined, replay: false, manual: true })
  assert.ok(f.rows()[0].revision > version)
  await resuming
  assert.equal(f.rows()[0].status, 'done')
  assert.equal(f.calls.length, 2)
})
