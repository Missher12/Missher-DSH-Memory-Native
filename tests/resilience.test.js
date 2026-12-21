import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CapturePipeline } from '../host/capture.js'
import { resolveConfig } from '../host/config.js'
import { parseExtraction } from '../host/extract.js'
import { memoryHealth } from '../host/health.js'
import { planRecallSelectionBatches, parseRecallSelectionResponse } from '../host/recall-selection.js'
import { MemoryIndex } from '../host/search.js'
import { MemoryStore } from '../host/store.js'

const example = { id: 'mem-2', revision: 1, scope: 'project', projectKey: 'example', kind: 'fact',
  status: 'active', content: '项目的称呼是「景行」。' }
const request = { session: { id: 'session' }, turnKey: '01', query: '项目的称呼是什么？',
  modelSelection: { provider: 'isolated', model: 'offline' }, slots: [{ query: '项目的称呼是什么？' }], candidates: [example] }
function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'memory-resilience-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new MemoryStore({ root }).open()
  const index = new MemoryIndex()
  const pipeline = new CapturePipeline({ store, index, config: resolveConfig(), ctx: { get: () => undefined }, ...options })
  t.after(() => pipeline.dispose())
  return { root, store, index, pipeline }
}

test('no evidence, cancellation, missing model and withheld evidence have distinct nonbillable outcomes', async t => {
  let calls = 0
  const service = { async *stream() { calls++; throw Error('unexpected provider call') } }
  const { pipeline } = setup(t, { ctx: { get: key => key === 'llm' ? service : undefined } })
  const cases = [
    [{ candidates: [] }, 'no-candidates'],
    [{ slots: [] }, 'no-questions'],
    [{ candidates: [{ ...example, status: 'deleted' }] }, 'no-eligible-evidence'],
    [{ canContinue: () => false }, 'cancelled'],
    [{ query: '这段信息禁止保存记忆，不要记住这些内容。' }, 'privacy'],
    [{ session: {} }, 'missing-identity'],
    [{ modelSelection: null }, 'route-unavailable'],
    [{ candidates: [{ ...example, quoted: true }] }, 'no-eligible-evidence'],
  ]
  for (const [override, code] of cases) {
    const r = await pipeline.selectRecall({ ...request, ...override })
    assert.equal(r.callState, 'not-sent')
    assert.equal(r.reasonCode, code)
    assert.ok(r.reason && !r.reason.includes(example.content))
  }
  assert.equal((await setup(t).pipeline.selectRecall(request)).reasonCode, 'service-unavailable')
  assert.equal(calls, 0)
  assert.equal(pipeline.status().budget.used, 0)
})

test('property: every slot is offered or has a reason, even with mixed private, missing and overlong evidence', () => {
  for (const size of [1, 2, 3, 16, 17, 54, 132, 139, 257]) {
    const slots = Array.from({ length: size }, (_, i) => ({ query: '编号' + i + '的名称是什么？' }))
    const candidates = slots.flatMap(({ query }, i) => {
      if (i % 5 === 0) return []
      const record = { ...example, id: 'r' + i, content: i % 5 === 1 ? '甲'.repeat(700) : '称呼为景行' + i,
        quoted: i % 5 === 2 }
      return [{ record, matchesByQuery: new Map([[query, { record, score: 1 }]]) }]
    })
    const { batches, omitted } = planRecallSelectionBatches({ slots, candidates, query: '项目名称', maxInputTokens: 550 })
    const seen = batches.flatMap(({ start, built }) => built.slots.map((_, i) => i + start))
    for (const { slot, code } of omitted) {
      seen.push(slot)
      assert.ok(['input-window', 'no-candidates', 'no-eligible-evidence', 'receipt-space'].includes(code))
    }
    assert.deepEqual(seen.sort((a, b) => a - b), slots.map((_, i) => i))
  }
})

test('mechanical JSON recovery preserves quoted punctuation, evidence and explicit completeness', () => {
  const content = '示例是 ",}" 和 ,]，保留原文。'
  const memory = JSON.stringify({ op: 'ADD', content, evidence: ['src1'] })
  const r = parseExtraction('{"complete":true,"memories":[' + memory.slice(0,-1) + ',},],}')
  assert.equal(r.complete, true)
  assert.equal(r.repaired, true)
  assert.deepEqual(r.items.map(x => x.content), [content])
  const selected = JSON.stringify({ slot: 0, id: example.id, revision: 1, quote: example.content })
  const response = parseRecallSelectionResponse('{"selections":[' + selected + ',],}', request.slots, request.candidates)
  assert.equal(response.complete, true)
  assert.equal(response.selections.length, 1)
  assert.equal(parseRecallSelectionResponse('{"selections":[' + selected.replace('景行', '猜测') + ',]}',
    request.slots, request.candidates).selections.length, 0)
  assert.throws(() => parseExtraction('{"memories":[,]}'))
  assert.equal(parseExtraction('{"memories":[' + memory + ',{"content":"未关闭').complete, false)
})

test('current readiness and outstanding review are orthogonal, and successful probes clear active errors', () => {
  const report = memoryHealth({ isolation: 'profile', capture: { partial: 3, unknown: 2, failed: 1 },
    checks: { capture: { stoppedPartial: 1 }, extraction: { lastStatus: 'done' },
      lexical: { runs: 110, failures: 1, failing: false }, injection: { attempts: 105, injected: 100, failures: 1, failing: false } } })
  assert.equal(report.status, 'ok')
  assert.equal(report.review.capture, 5)
  assert.equal(report.components.injection.state, 'ready')
  assert.equal(report.components.lexical.state, 'ready')
  assert.equal(memoryHealth({ isolation:'profile', checks: { injection: { injected:100, failures:1, failing:true } } }).status,'attention')
})

test('stalled adapters cannot freeze unrelated requests or trigger a second bill', { timeout: 4000 }, async t => {
  let calls = 0
  const service = { async *stream({ signal }) {
    ++calls
    if (calls === 1) {
      t.after(() => assert.equal(signal.aborted, true))
      await new Promise(() => {})
      return
    }
    yield { type:'text-delta', text: '{"selections":[]}' }
    yield { type:'finish', reason: { kind:'stop' } }
    if (calls === 2) await new Promise(() => {})
  } }
  const opts = { streamIdleMs: 45, ctx: { get: () => service } }
  const { root, pipeline, store, index } = setup(t, opts)
  const first = await pipeline.selectRecall(request)
  assert.equal(first.callState, 'unknown')
  assert.equal(first.reasonCode, 'stream-idle')
  const second = await pipeline.selectRecall({ ...request, turnKey: '02' })
  assert.equal(second.state, 'completed')
  assert.equal((await pipeline.selectRecall(request)).reused, true)
  pipeline.dispose()
  const restarted = new CapturePipeline({ ...opts, store, index, config: resolveConfig() })
  t.after(() => restarted.dispose())
  assert.equal((await restarted.selectRecall(request)).callState, 'unknown')
  assert.equal(calls, 2)
})

test('long streams with progress are never cut off by elapsed time or an output cap', async t => {
  const service = { async *stream(options) {
    assert.ok(!Object.hasOwn(options,'maxTokens'))
    for (let i = 0; i < 14; i++) {
      await new Promise(resolve => setTimeout(resolve, 11))
      yield { type: 'reasoning-delta', text: '推理'.repeat(9000) }
    }
    yield { type:'text-delta', text:'{"selections":[]}' }
    yield { type:'finish', reason:{kind:'stop'} }
    yield { type:'usage', usage: { outputTokens: 30000 } }
  } }
  const { pipeline } = setup(t, { streamIdleMs: 120, ctx: { get: () => service } })
  assert.equal((await pipeline.selectRecall(request)).state, 'completed')
})

test('a missing context reader and unresponsive optional model metadata cannot block the call', { timeout: 3500 }, async t => {
  let calls = 0
  const service = { resolveModelInfo: () => new Promise(() => {}), async *stream() {
    calls++
    yield { type:'text-delta', text: '{"selections":[]}' }
    yield { type:'finish', reason: { kind:'stop' } }
  } }
  const { pipeline } = setup(t, { ctx: { get: () => service } })
  const result = await pipeline.selectRecall({ ...request, session: { id: 's', requestContext() { throw Error('host unavailable') } } })
  assert.equal(result.state, 'completed')
  assert.equal(calls, 1)
})

import { createRecoveryLog, ReceiptReview } from '../host/recovery.js'
import { readRecallSelection, recallSelectionId, writeRecallSelection } from '../host/recall-journal.js'
import { isSafeRecallRecord } from '../host/recall-flow.js'
import { openMemoryRuntime } from '../host/startup.js'
import { listMemories } from '../host/remote-contract.js'
import { recallSelectionKey } from '../host/recall-selection.js'

test('partial evidence is verified against the current authority but never promoted to an injected answer', async t => {
  const { root, store } = setup(t)
  const result = store.write({ scope:'project', projectKey:'example', kind:'fact', content:example.content, confidence:0.97 })
  assert.ok(result.ok)
  const record = store.list('project','example')[0]
  const { id, revision } = record
  const ref = { slot:0,id,revision,scope:'project',projectKey:'example',start:0,length:record.content.length,
    digest:recallSelectionKey({slot:0,id,revision,quote:record.content}) }
  const partial = { id:recallSelectionId('s','paid'),callState:'completed',state:'partial',slotCount:54,
    selectionRefs:[ref, { ...ref, slot:55 }, { ...ref, projectKey:'example-other' }, { ...ref, revision:revision+1 },
      { ...ref, digest:'untrusted' }], candidateRefs:[{id,revision}] }
  const unknown = { id:recallSelectionId('s','unknown'),callState:'unknown',state:'unknown',selectionRefs:[ref] }
  const reservations = [partial,unknown, {id:recallSelectionId('s','stale'),callState:'requested',requestedAt:1},
    {id:recallSelectionId('s','live'),callState:'requested',requestedAt:Date.now()}]
  for (const row of reservations) writeRecallSelection(root,row)
  const review = new ReceiptReview(reservations)
  const check = () => review.inspect(store, isSafeRecallRecord)
  assert.deepEqual(review.summary(),{unknown:2,partial:1,failed:0,pending:1,references:5,unreadable:0})
  const audit = await check()
  assert.equal(audit.verified,1)
  assert.equal(audit.unverified,4)
  assert.equal(audit.distinct,1)
  assert.equal(audit.details.length,3)
  const item=audit.details.find(row=>row.state==='partial')
  assert.equal(item.slots,54)
  assert.equal(item.verified,1)
  assert.equal(item.unverified,4)
  assert.equal(audit.details.filter(row=>row.state==='unknown').length,2)
  assert.ok(audit.details.every(row=>row.at===null||Number.isSafeInteger(row.at)))
  for (const privateData of [record.content, 'example', id, partial.id]) assert.ok(!JSON.stringify(audit).includes(privateData))
  assert.deepEqual(readRecallSelection(root, partial.id), partial)
  assert.equal(readRecallSelection(root,unknown.id).state,'unknown')
  assert.equal((await check()).verified,1)
  store.append({ ...record, status:'deleted', revision:revision+1,updatedAt:record.updatedAt+1 })
  assert.equal((await check()).verified,0)
  assert.equal(readRecallSelection(root, partial.id).state,'partial')
  assert.equal(store.list('project','example').length,0)
  writeFileSync(join(root,'recall','selection',unknown.id+'.json'),'{broken')
  assert.equal((await check()).unreadable,1)
})

test('events are bounded, aggregate repeats and only carry allowlisted metadata', () => {
  let now = 10_000
  const log = createRecoveryLog(() => now)
  for (let i = 0; i < 100; i++) { log.add('local-replay',1); now += 65000 }
  log.add('do not include the prompt')
  log.add('index-rebuilt',1)
  log.add('index-rebuilt',1)
  const recent = log.snapshot()
  assert.equal(recent.length,24)
  assert.deepEqual(recent[0],{ code:'index-rebuilt', count:2, at:now })
  const health = memoryHealth({ isolation:'profile',checks:{recent:[{ ...recent[0],secret:'raw text' },
    { code:'sensitive',raw:'another secret' }] } })
  assert.deepEqual(health.recent,[recent[0]])
})

test('missing or stale index rows can be rebuilt without writing memory, and a healthy repeat is a no-op', t => {
  const root = mkdtempSync(join(tmpdir(),'recovery-index-'))
  t.after(() => rmSync(root,{ recursive:true,force:true }))
  const log = createRecoveryLog()
  const runtime = openMemoryRuntime({ root, onRecovery:log.add })
  t.after(() => runtime.dispose())
  const { store, index } = runtime
  assert.ok(store.write({ scope:'global',kind:'fact',content:example.content,confidence:0.98 }).ok)
  const [record] = store.listAll()
  const path = join(root,'global','memories.jsonl')
  const before = readFileSync(path)
  for (const sabotage of [() => index.remove(record.id), () => index.upsert({ ...record, content:'过时的称呼' }),
    () => index.upsert({ ...record, revision:9 }), () => index.upsert({ ...record, projectKey:'foreign',scope:'project' })]) {
    sabotage()
    assert.equal(runtime.checkIndex().state,'repaired')
    assert.equal(runtime.checkIndex().state,'ready')
    assert.equal(index.search('景行')[0].record.id,record.id)
    assert.deepEqual(readFileSync(path),before)
  }
  assert.equal(log.snapshot()[0].count,4)
})

for (const route of ['recall','panel','direct']) {
  test('a fresh missing row must recover on every ' + route + ' search even within one minute', t => {
    const root = mkdtempSync(join(tmpdir(),'recovery-repeat-'))
    t.after(() => rmSync(root,{recursive:true,force:true}))
    const events = []
    const runtime = openMemoryRuntime({root,clock:()=>1750000000000,onRecovery:code=>events.push(code)})
    t.after(() => runtime.dispose())
    const {store,index} = runtime
    for (let i=0; i<8; i++) assert.ok(store.write({
      scope:'global',kind:'fact',content:'潮汐归档标记 '+(10000+i),confidence:0.98,
    }).ok)
    const path = join(root,'global','memories.jsonl'), original = readFileSync(path)
    const records = store.listAll()
    assert.equal(records.length,8)
    const find = query => route==='panel'
      ? listMemories(runtime,{scope:'global',query,limit:20}).items
      : (route==='recall'?runtime:index).search(query,{limit:20}).map(hit=>hit.record)
    for (let n=0; n<16; n++) {
      const row = records[(n*5)%records.length]
      index.remove(row.id)
      assert.equal(index.size,records.length-1)
      assert.ok(find(row.content).some(hit=>hit.id===row.id),route+' missed on attempt '+(n+1))
      assert.equal(index.size,records.length)
      find(row.content)
      assert.equal(events.length,n+1)
    }
    assert.deepEqual(events,Array(16).fill('index-rebuilt'))
    assert.deepEqual(readFileSync(path),original)
  })
}

test('a blocked size repair backs off across readers and recovers when the authority is readable', t => {
  const root = mkdtempSync(join(tmpdir(),'recovery-blocked-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  let now = Date.now(), probes = 0, healthy = false
  const events = []
  const runtime = openMemoryRuntime({root,clock:()=>now,onRecovery:code=>events.push(code)})
  t.after(() => runtime.dispose())
  const {store,index} = runtime
  assert.ok(store.write({scope:'global',kind:'fact',content:example.content,confidence:.98}).ok)
  const [row] = store.listAll(), original = store.stats.bind(store)
  const path = join(root,'global','memories.jsonl'), before = readFileSync(path)
  store.stats = () => { probes++; return healthy ? original() : [{corrupt:1}] }
  index.remove(row.id)
  for (let i=0;i<10;i++) {
    runtime.search('景行')
    index.searchPage('景行')
    now += 5999
  }
  assert.equal(probes,1)
  assert.equal(runtime.indexProblem(),true)
  assert.deepEqual(events,[])
  healthy = true
  now += 10
  assert.equal(index.searchPage('景行').hits[0]?.record.id,row.id)
  assert.equal(runtime.indexProblem(),false)
  assert.deepEqual(events,['index-rebuilt'])
  assert.deepEqual(readFileSync(path),before)
})

import { readCaptureTasks, updateCaptureTask } from '../host/capture-journal.js'

const userFact = '本项目的构建工具固定使用 pnpm，禁止混用 npm。'
function captureTurn(pipeline, id = 'one', text = userFact) {
  const session = { id:'s-'+id,header:{cwd:'/tmp/recovery-'+id},requestHeader:() => ({config:{provider:'fake',model:'local'}}) }
  pipeline.observe(session, { type:'user/message',data:{id,role:'user',source:{kind:'user'},content:[{type:'text',text}]} })
  pipeline.observe(session, { type:'turn/end',data:{reason:{kind:'completed'}} })
}
function llmFixture(onCall = () => {}) {
  let calls = 0
  const llm = { async *stream(options) {
    calls++
    await onCall(options,calls)
    yield {type:'text-delta',text:JSON.stringify({complete:true, memories:[{op:'ADD',kind:'fact',scope:'project',content:userFact,confidence:0.98}]})}
    yield {type:'finish',reason:{kind:'stop'}}
  } }
  return { config:resolveConfig({capture:{minTurnChars:0}}),ctx:{get:key => key === 'llm' ? llm : undefined},calls:() => calls }
}

test('a second host must not turn a live paid request into an unknown or authorize a duplicate', {timeout:15000}, async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers()
  const opts = llmFixture(async () => { started.resolve(); await finish.promise })
  const { root,store,index,pipeline } = setup(t,opts)
  captureTurn(pipeline)
  try {
    await started.promise
    const second = new CapturePipeline({ ...opts,store,index })
    t.after(() => second.dispose())
    await second.resume()
    const task = readCaptureTasks(root)[0]
    assert.equal(task.status,'running')
    assert.equal(task.callState,'requested')
    assert.equal(second.retry(task.id,{confirmUnknown:true}).ok,false)
  } finally { finish.resolve(); await pipeline.flush() }
  assert.equal(opts.calls(),1)
  assert.equal(store.listAll().length,1)
  assert.equal(readCaptureTasks(root)[0].status,'done')
})

test('a transient local failure during apply reuses the paid response and a permanent one stops', async t => {
  for (const code of ['EBUSY','EMFILE','EACCES','ENOSPC']) {
    const temporary = ['EBUSY','EMFILE'].includes(code)
    const log = createRecoveryLog()
    const opts = llmFixture()
    const { root,store,pipeline } = setup(t,{...opts,onRecovery:log.add})
    const append = store.append.bind(store)
    let attempts = 0
    store.append = (...args) => {
      if (!attempts++) throw Object.assign(new Error('private path /Users/hidden'),{code})
      return append(...args)
    }
    captureTurn(pipeline)
    await pipeline.flush()
    await pipeline.resume()
    const task = readCaptureTasks(root)[0]
    assert.equal(task.callState,'completed')
    assert.equal(task.status,temporary ? 'done' : 'failed',code)
    assert.equal(attempts,temporary ? 2 : 1)
    assert.equal(opts.calls(),1)
    assert.equal(log.snapshot().some(row=>row.code==='local-write'),temporary)
    assert.equal(store.listAll().length,temporary ? 1 : 0)
    assert.ok(task.resultText)
    assert.ok(!String(task.reason).includes('/Users/hidden'))
  }
})

test('revoking session writes in flight or before replay cannot apply a return or start a second call', async t => {
  let enabled = true
  const opts = llmFixture(() => { enabled = false })
  const { root,store,pipeline } = setup(t,{...opts,canWrite:() => enabled,allowsHistory:() => enabled})
  captureTurn(pipeline)
  await pipeline.flush()
  const [task] = readCaptureTasks(root)
  assert.equal(task.status,'skipped')
  assert.equal(task.callState,'completed')
  assert.equal(store.listAll().length,0)
  updateCaptureTask(root,task.id,{ status:'pending', replay:true })
  await pipeline.resume()
  assert.equal(readCaptureTasks(root)[0].status,'skipped')
  assert.equal(store.listAll().length,0)
  assert.equal(opts.calls(),1)
})

test('a stalled extraction is isolated, and reboot with an unknown outcome never charges again', async t => {
  const opts = llmFixture(async (_,i) => { if (i===1) await new Promise(()=>{}) })
  const { root,store,index,pipeline } = setup(t,{...opts,streamIdleMs:80})
  captureTurn(pipeline,'a')
  captureTurn(pipeline,'b')
  await pipeline.flush()
  assert.deepEqual(readCaptureTasks(root).map(task=>task.status).sort(),['done','unknown'])
  assert.equal(readCaptureTasks(root).find(task=>task.status==='unknown').resultFailureCode,'STREAM_IDLE')
  const second = new CapturePipeline({...opts,store,index})
  t.after(() => second.dispose())
  await second.resume()
  assert.equal(opts.calls(),2)
  assert.equal(store.listAll().length,1)
})

import { SemanticRecallIndex } from '../host/semantic-index.js'
import { ObsidianSync } from '../host/obsidian-sync.js'
import { setTimeout as delay } from 'node:timers/promises'

test('invalid embedding batches stay queued, recover on the next local search, and never rank a foreign record', async t => {
  for (const bad of [[],[NaN],Array(384).fill(0),[1,2]]) {
    let broken = true
    const log = createRecoveryLog()
    const { root } = setup(t)
    const engine = {state:'ready', async embed(texts,mode) {
      return texts.map((text,i) => mode === 'passage' && broken && i === 0 ? bad : [1,...Array(383).fill(0)])
    } }
    const index = new SemanticRecallIndex(root,{engine,retryDelayMs:0,onRecovery:log.add})
    t.after(()=>index.dispose())
    const projectKey = example.projectKey
    const records = [{...example,contentHash:'a'}, {...example,id:'r2',contentHash:'b'},
      {...example,id:'foreign',projectKey:'elsewhere',contentHash:'c'}]
    await index.search(['景行'],records,{projectKey})
    await index.settle()
    assert.equal(index.status().state,'failed')
    assert.equal(index.status().queued,2)
    broken=false
    await index.search(['景行'],records,{projectKey})
    await index.settle()
    const [hits] = await index.search(['景行'],records,{projectKey})
    assert.equal(index.status().state,'ready')
    assert.deepEqual(hits.map(hit=>hit.record.id).sort(),['mem-2','r2'])
    assert.deepEqual(log.snapshot().map(row=>row.code),['semantic-restored'])
  }
})

test('vault retries keep the dirty set, coalesce new changes and never replay a manual conflict decision', async t => {
  const { root,store,index } = setup(t)
  const config = {autoSync:true,vaultPath:join(root,'vault'),folder:'Memory'}
  const log = createRecoveryLog()
  const sync = new ObsidianSync({ root,store,index,getConfig:()=>config,retryDelayMs:45,onRecovery:log.add })
  t.after(()=>sync.dispose())
  const seen = []
  sync.reconcile = async request => {
    seen.push(request)
    if (seen.length !== 2) throw Object.assign(new Error('busy'),{code:'EBUSY'})
    return {at:Date.now(),errors:[],conflicts:[]}
  }
  await assert.rejects(sync.run({automatic:true,fullScan:false,files:['A.md'],recordIds:['r2'],purgedRecordIds:['deleted']}))
  assert.ok(sync.status().retryAt > 0)
  sync.changedFiles.add('B.md')
  await delay(135)
  assert.equal(seen.length,2)
  assert.deepEqual([...seen[1].files].sort(),['A.md','B.md'])
  assert.deepEqual([...seen[1].recordIds],['r2'])
  assert.deepEqual([...seen[1].purgedRecordIds],['deleted'])
  assert.equal(sync.status().retryAt,null)
  assert.equal(log.snapshot()[0].code,'obsidian-restored')
  await assert.rejects(sync.run({key:'conflict',token:'secret',side:'left'}))
  await delay(135)
  assert.equal(seen.length,3)
  assert.equal(sync.status().retryAt,null)
  await assert.rejects(sync.run({automatic:true,fullScan:true}))
  config.autoSync=false
  await delay(135)
  assert.equal(seen.length,4)
})

import { appendFileSync } from 'node:fs'
import { CAPTURE_DIR,TASKS_FILE,TURNS_FILE } from '../host/capture-journal.js'

test('a damaged latest revision cannot reopen billing from an older pending task', async t => {
  for (const file of [TASKS_FILE,TURNS_FILE,null]) {
    const opts = llmFixture()
    const { root,store,index,pipeline } = setup(t,{...opts,config:resolveConfig({capture:{minTurnChars:0,automatic:false}})})
    captureTurn(pipeline,'damaged')
    await pipeline.flush()
    const [task] = readCaptureTasks(root)
    assert.equal(task.status,'pending')
    pipeline.dispose()
    if (file) appendFileSync(join(root,CAPTURE_DIR,file),'{"id":"broken\\n')
    else updateCaptureTask(root,task.id,{callState:'completed',resultText:undefined})
    const next = new CapturePipeline({...opts,store,index})
    t.after(()=>next.dispose())
    await next.resume()
    assert.equal(opts.calls(),0,file)
    if (file) assert.ok(next.status().degraded)
    else assert.equal(readCaptureTasks(root)[0].status,'unknown')
  }
})

test('a legacy confirmed format failure auto-recovers exactly once, with no model and no child calls',async t=>{
  const opts=llmFixture()
  const {root,store,index,pipeline}=setup(t,{...opts,config:resolveConfig({capture:{minTurnChars:0,automatic:false}})})
  captureTurn(pipeline,'old')
  await pipeline.flush()
  const [task]=readCaptureTasks(root)
  const resultText=JSON.stringify({complete:true,memories:[{op:'ADD',kind:'fact',scope:'project',content:userFact,confidence:0.98}]}).slice(0,-1)+',}'
  updateCaptureTask(root,task.id,{status:'failed',resultParseFailed:true,callState:'completed',resultFinishKind:'stop',resultText})
  const log=createRecoveryLog()
  for(let round=0;round<3;round++) {
    const next=new CapturePipeline({...opts,store,index,onRecovery:log.add})
    await next.resume()
    next.dispose()
    assert.equal(opts.calls(),0)
    assert.equal(readCaptureTasks(root).length,1)
    assert.equal(readCaptureTasks(root)[0].status,'done')
    assert.equal(store.listAll().length,1)
  }
  assert.equal(log.snapshot().filter(row=>row.code==='local-replay').reduce((n,x)=>n+x.count,0),1)
})

test('background audit yields between chunks, stops on new activity and never publishes across a concurrent delete',async t=>{
  const {root,store}=setup(t)
  store.write({scope:'global',kind:'fact',content:'分片索引检查用样本',confidence:.96})
  const [base]=store.listAll()
  const path=join(root,'global','memories.jsonl')
  appendFileSync(path,Array.from({length:4500},(_,i)=>JSON.stringify({...base,id:'mem_generated_'+i,content:'分片巡检'+i})).join('\n')+'\n')
  const runtime=openMemoryRuntime({root})
  t.after(()=>runtime.dispose())
  const log=[]
  const pending=runtime.inspectIndex(()=>{log.push(1);return log.length<2})
  assert.equal((await pending).state,'interrupted')
  assert.equal(runtime.indexProblem(),false)
  const audit=runtime.inspectIndex()
  runtime.store.append({...base,status:'deleted',revision:2,updatedAt:base.updatedAt+1})
  assert.equal((await audit).state,'interrupted')
  assert.equal((await runtime.inspectIndex()).state,'ready')
  assert.equal(runtime.index.size,4500)
  runtime.index.remove('mem_generated_5')
  assert.equal((await runtime.inspectIndex()).state,'repaired')
  assert.equal(runtime.index.size,4500)
  assert.equal(runtime.search('分片索引检查用样本').some(hit=>hit.record.id===base.id),false)
})

test('property: a mismatched task, source or text range cannot feed a provider or a local replay', async t => {
  const opts = llmFixture()
  const {root,store,index,pipeline} = setup(t,{...opts,config:resolveConfig({capture:{minTurnChars:0,automatic:false}})})
  for (let i=0;i<7;i++) captureTurn(pipeline,'guard-'+i)
  await pipeline.flush()
  pipeline.dispose()
  const rows = readCaptureTasks(root)
  assert.equal(rows.length,7)
  const paid = {callState:'completed',resultFinishKind:'stop',resultText:JSON.stringify({complete:true,
    memories:[{op:'ADD',kind:'fact',scope:'project',content:userFact,confidence:0.99}]})}
  const bad = [
    {sessionId:rows[1].sessionId},
    {projectKey:rows[2].projectKey},
    {segment:rows[3].segment,sourceIds:rows[3].sourceIds},
    {sourceIds:rows[4].sourceIds},
    {from:-1},
    {to:99999,...paid},
    {from:0,to:0,...paid},
  ]
  for (const [i,row] of rows.entries()) {
    const {from,to,...changes}=bad[i]
    if (from!=null || to!=null) changes.segment={...row.segment,entries:row.segment.entries.map(ref=>({
      ...ref,from:from??ref.from,to:to??ref.to}))}
    updateCaptureTask(root,row.id,changes)
  }
  const resumed=new CapturePipeline({...opts,store,index})
  t.after(()=>resumed.dispose())
  await resumed.resume()
  assert.equal(opts.calls(),0)
  assert.equal(store.listAll().length,0)
  for(const task of readCaptureTasks(root)) {
    assert.ok(['skipped','failed'].includes(task.status))
    assert.doesNotMatch(task.reason,/pnpm/)
  }
})

test('failed parsing or local application reports failure once without raw diagnostics or double charging', async t=>{
  for (const kind of ['parse','disk']) {
    const opts=llmFixture(),events=[]
    if (kind==='parse') opts.ctx={get:key=>key==='llm'?{async *stream(){
      yield {type:'text-delta',text:'bad output /Users/hidden'}
      yield {type:'finish',reason:{kind:'stop'}}
    }}:undefined}
    const {root,store,pipeline}=setup(t,{...opts,onExtraction:e=>events.push(e)})
    if (kind==='disk') store.append=()=>{throw Object.assign(new Error('private data'),{code:'ENOSPC'})}
    captureTurn(pipeline,kind)
    await pipeline.flush()
    const [row]=readCaptureTasks(root)
    assert.equal(row.status,'failed')
    assert.equal(row.callState,'completed')
    assert.equal(events.length,1)
    assert.equal(events[0].status,'failed')
    assert.equal(events[0].calls,1)
    assert.doesNotMatch(JSON.stringify([row.reason,events]),/private data|Users|bad output/)
  }
})

test('property: the capture view agrees with the authority across caches, tied times, deletes, additions and externally edited scopes', t => {
  const {root,store}=setup(t)
  const record=store.write({scope:'global',kind:'fact',confidence:.96,content:'来源追踪样本'}).record
  const file=join(root,'global','memories.jsonl')
  const rows=Array.from({length:1025},(_,i)=>({...record,id:'mem_sample_'+i,content:'来源样本'+i,
    status:['active','candidate','active','archived','deleted'][i%5],updatedAt:record.updatedAt-i%17,
    captureTaskId: i%7===0?'task_'+i:null,sourceRefs:i%11===0?[{sessionId:'s',sourceId:'source_'+i}]:[]}))
  appendFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  const check=runtime=>{
    const data=runtime.store
    const view=data.captureView('global',null)
    const all=data.list('global',null,{includeDeleted:true})
    const ids=rs=>rs.map(r=>r.id)
    assert.deepEqual(ids(view.linked),ids(all.filter(r=>['candidate','active'].includes(r.status)&&(r.captureTaskId||r.sourceRefs?.length))))
    assert.deepEqual(ids(view.deleted).sort(),ids(all.filter(r=>r.status==='deleted')).sort())
    assert.equal(data.captureView('global',null),view)
    for(const row of view.linked)assert.equal(row,data.find(row.id))
  }
  const first=openMemoryRuntime({root});check(first);first.dispose()
  const second=openMemoryRuntime({root})
  t.after(()=>second.dispose())
  assert.equal(second.metrics.cacheHit,true);check(second)
  second.store.append({...rows[1],revision:2,status:'deleted',updatedAt:record.updatedAt+2})
  check(second)
  second.store.append({...rows[6],revision:2,captureTaskId:'task_z',updatedAt:record.updatedAt+3})
  check(second)
  appendFileSync(file,JSON.stringify({...rows[2],revision:2,status:'deleted',updatedAt:record.updatedAt+4})+'\n')
  second.store.refreshScope('global',null)
  check(second)
})

test('property: capture pruning preserves exact matches, tombstones, replay keys and similarity order across cold and warmed scopes',t=>{
  const {root,store}=setup(t)
  const base=store.write({scope:'global',kind:'fact',confidence:.94,content:'来源保管样本'}).record
  const file=join(root,'global','memories.jsonl')
  const rows=Array.from({length:700},(_,i)=>({...base,id:'mem_probe_'+i,content:'存档资料'+i,
    kind:['preference','fact','decision','episode'][i%4],topic:[null,'档案','保管'][i%3],
    // Deliberate collisions in the first eight digits may not create a false match.
    contentHash:(i%117).toString(16).padStart(8,'0')+String(i).padStart(56,'0'),
    captureKey:i%31===0?'saved-'+i:null,updatedAt:base.updatedAt-i%13,
    status:['active','candidate','archived','active','deleted'][i%5]}))
  appendFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  for(const round of [0,1,2]){
    const runtime=openMemoryRuntime({root})
    try{
      assert.equal(runtime.metrics.cacheHit,Boolean(round))
      const data=runtime.store
      if (round===1) {
        assert.throws(()=>data.append({...rows[19],revision:2,status:'active'}),/deleted|purged/)
        data.append({...rows[18],revision:2,status:'active',updatedAt:base.updatedAt+9})
      }
      const sample=rows.filter((_,i)=>i%53===0).map(row=>row.contentHash)
      const scan=[...data.captureChecks(sample)]
      const all=data.listAll({includeDeleted:true})
      const relevant=row=>row.status==='deleted'||row.captureKey!=null||sample.includes(row.contentHash)
      const ids=rs=>rs.map(row=>row.id)
      assert.deepEqual(ids(scan.filter(relevant)).sort(),ids(all.filter(relevant)).sort())
      for(const kind of ['fact','episode','decision','preference'])for(const topic of [null,'档案','保管','不存在']){
        const item={kind,topic,scope:'global',projectKey:null}
        const eligible=r=>r.kind===kind&&['active','candidate'].includes(r.status)&&(topic===null||r.topic===null||r.topic===topic)
        assert.deepEqual(ids(data.similarRecords(item)),ids(all.filter(eligible)))
      }
      if(round===1)assert.ok(scan.length<all.length/2)
    }finally{runtime.dispose()}
  }
})

test('property: receipt verification keeps independent valid quotes and rejects stale, malformed and conflicting references', async()=>{
  const { verifySelectionBatch }=await import('../host/recall-selection.js')
  const slots=[{query:'甲'},{query:'乙'}]
  const b={...example,id:'mem-3',content:'另一条原文'}
  const byId=new Map([example,b].map(record=>[record.id,{record}]))
  const ref=(record,slot)=>({slot,id:record.id,revision:1,start:0,length:record.content.length,
    scope:'project',projectKey:'example',digest:recallSelectionKey({slot,id:record.id,revision:1,quote:record.content})})
  const aRef=ref(example,0),bRef=ref(b,1)
  const valid={candidateRefs:[example,b].map(({id,revision})=>({id,revision})),selectionRefs:[aRef,bRef]}
  const check=patch=>verifySelectionBatch({...valid,...patch},slots,byId)
  assert.deepEqual(check({}).selections.map(x=>x.slot),[0,1])
  assert.equal(check({selectionRefs:[]}).stale,false)
  for(const invalid of [{id:'wrong'},{revision:2},{scope:'global'},{projectKey:'other'},{start:1},{length:999},{digest:''}]){
    const outcome=check({selectionRefs:[aRef,{...bRef,...invalid}]})
    assert.equal(outcome.stale,true)
    assert.deepEqual(outcome.invalidSlots,[1])
    assert.deepEqual(outcome.selections.map(x=>x.id),[example.id])
  }
  for(const invalid of [null,{},[null,'x'],['z'],[{}]]){
    const outcome=check({candidateRefs:invalid})
    assert.equal(outcome.stale,true)
    assert.equal(outcome.selections.length,0)
  }
  assert.deepEqual(check({selectionRefs:[aRef,ref(b,0),bRef]}).selections.map(x=>x.slot),[1])
  assert.deepEqual(check({selectionRefs:[aRef,aRef,bRef]}).selections.map(x=>x.slot),[0,1])
})

test('a redirected or unreadable reservation directory cannot authorize a charge or receive a write',async t=>{
  const {symlinkSync,mkdirSync,readdirSync}=await import('node:fs')
  for (const parent of [true,false]) {
    const opts=llmFixture()
    const {root,pipeline}=setup(t,opts)
    const target=mkdtempSync(join(tmpdir(),'dsh-memory-other-'))
    t.after(()=>rmSync(target,{recursive:true,force:true}))
    const parentDir=join(root,'recall')
    mkdirSync(parentDir,{recursive:true})
    if(parent)rmSync(parentDir,{recursive:true})
    symlinkSync(target,parent?parentDir:join(parentDir,'selection'),'dir')
    const result=await pipeline.selectRecall(request)
    assert.equal(opts.calls(),0)
    assert.ok(['unknown','not-sent'].includes(result.callState))
    assert.ok(['receipt-unreadable','journal-unavailable'].includes(result.reasonCode))
    assert.deepEqual(readdirSync(target),[])
  }
})

test('receipt audit yields, preserves a concurrent reservation and discloses only bounded metadata',async t=>{
  const {root,store}=setup(t)
  const {mkdirSync}=await import('node:fs')
  const folder=join(root,'recall','selection');mkdirSync(folder,{recursive:true})
  for(let i=1;i<=106;i++){
    const id=recallSelectionId('s',String(i))
    writeFileSync(join(folder,id+'.json'),JSON.stringify({id,state:'unknown',callState:'unknown',slotCount:2,
      requestedAt:i,route:{model:'do-not-display'},reason:'private path /Users/private',selectionRefs:[]}))
  }
  const audit=new ReceiptReview()
  const ongoing=audit.inspect(store,isSafeRecallRecord)
  audit.observe({id:'inflight',callState:'requested',requestedAt:Date.now()})
  await assert.rejects(ongoing,/changed/)
  assert.equal(audit.summary().pending,1)
  const checked=await audit.inspect(store,isSafeRecallRecord)
  assert.equal(checked.unknown,106)
  assert.equal(checked.details.length,100)
  assert.equal(checked.details[0].at,106)
  assert.equal(checked.details.at(-1).at,7)
  assert.doesNotMatch(JSON.stringify(checked),/do-not-display|Users|private|recall_/)
})

test('confirmed local storage failure heals once on the next startup without a new provider call',async t=>{
  const opts=llmFixture()
  const {root,store,index,pipeline}=setup(t,opts)
  const write=store.append.bind(store), events=[]
  store.append=()=>{throw Object.assign(Error('full'),{code:'ENOSPC'})}
  captureTurn(pipeline,'disk-space')
  await pipeline.flush()
  const [failed]=readCaptureTasks(root)
  assert.equal(failed.status,'failed')
  assert.ok(failed.resultText)
  assert.equal(pipeline.status().tasks[0].recovery.localOnly,true)
  await pipeline.resume()
  assert.equal(readCaptureTasks(root)[0].revision,failed.revision)
  pipeline.dispose()
  store.append=write
  for(let i=0;i<2;i++){
    const next=new CapturePipeline({...opts,store,index,onExtraction:e=>events.push(e)})
    try{await next.resume()}finally{next.dispose()}
  }
  assert.equal(opts.calls(),1)
  assert.equal(store.listAll().length,1)
  assert.deepEqual(events.map(e=>[e.status,e.calls]),[['done',0]])
  assert.equal(readCaptureTasks(root)[0].status,'done')
})

test('local-only recovery refuses an unknown or changed task and cannot spawn paid children for a partial return',async t=>{
  const opts=llmFixture()
  const {root,store,index,pipeline}=setup(t,{...opts,config:resolveConfig({capture:{minTurnChars:0,automatic:false}})})
  captureTurn(pipeline,'safe-replay')
  await pipeline.flush()
  pipeline.dispose()
  const [row]=readCaptureTasks(root)
  updateCaptureTask(root,row.id,{status:'unknown',callState:'unknown'})
  const next=new CapturePipeline({...opts,store,index})
  t.after(()=>next.dispose())
  assert.equal(next.retry(row.id,{localOnly:true,confirmUnknown:true}).ok,false)
  const current=updateCaptureTask(root,row.id,{status:'failed',callState:'completed',resultFinishKind:'length',
    resultTruncated:true,resultText:JSON.stringify({complete:false,memories:[
      {op:'ADD',scope:'project',kind:'fact',content:userFact,confidence:.99}]})})
  assert.equal(next.retry(row.id,{localOnly:true,expectedRevision:row.revision}).ok,false)
  assert.equal(next.retry(row.id,{localOnly:true,expectedRevision:current.revision}).ok,true)
  await next.flush()
  const tasks=readCaptureTasks(root)
  assert.equal(tasks.length,1)
  assert.equal(tasks[0].status,'partial')
  assert.equal(store.listAll().length,1)
  assert.equal(opts.calls(),0)
})

test('property: descendants of legacy sources inherit the original project, consent time and range without extending any of them',async t=>{
  const {captureTaskIdOf,writeCaptureTask,SOURCE_DIR}=await import('../host/capture-journal.js')
  const opts=llmFixture()
  const {root,store,index,pipeline}=setup(t,{...opts,config:resolveConfig({capture:{minTurnChars:0,automatic:false}})})
  captureTurn(pipeline,'early',userFact)
  await pipeline.flush()
  pipeline.dispose()
  const [parent]=readCaptureTasks(root)
  const file=join(root,CAPTURE_DIR,SOURCE_DIR,parent.sourceIds[0]+'.json')
  const source=JSON.parse(readFileSync(file,'utf8'));delete source.projectKey
  writeFileSync(file,JSON.stringify(source))
  updateCaptureTask(root,parent.id,{status:'done',segment:{...parent.segment,entries:parent.segment.entries.map(r=>({...r,from:1}))}})
  const doc={...parent.segment,entries:parent.segment.entries.map(r=>({...r,from:1}))}
  function child(name,overrides={}) {
    const turnKey='followup-'+name,createdAt=parent.createdAt+60000
    const id=captureTaskIdOf({...parent,turnKey,segmentIndex:0,total:1})
    writeCaptureTask(root,{...parent,id,turnKey,parentTaskId:parent.id,segment:doc,createdAt,...overrides})
    return id
  }
  const denied=[child('foreign',{projectKey:'another'}),child('expanded',{segment:parent.segment}),
    child('missing',{parentTaskId:'cap_'+'a'.repeat(24)})]
  const cycle=child('cycle');denied.push(cycle);updateCaptureTask(root,cycle,{parentTaskId:cycle})
  const early=child('early');denied.push(early)
  const next=new CapturePipeline({...opts,store,index,allowsHistory:(_,at)=>at>parent.createdAt+30000})
  try{await next.resume()}finally{next.dispose()}
  assert.equal(opts.calls(),0)
  const next2=new CapturePipeline({...opts,store,index})
  t.after(()=>next2.dispose())
  for(const id of denied.slice(0,4))updateCaptureTask(root,id,{status:'pending',callState:'not-sent'})
  const ok=child('ok')
  await next2.resume()
  assert.equal(opts.calls(),1)
  const rows=readCaptureTasks(root)
  assert.equal(rows.find(r=>r.id===ok).status,'done')
  for(const id of denied)assert.equal(rows.find(r=>r.id===id).status,'skipped')
})

test('property: malformed stored batch metadata cannot inject a nested response, leak strings or trigger a new selection',async t=>{
  const {recallSelectionId,writeRecallSelection,readRecallSelection,sanitizeRecallSelectionBytes}=await import('../host/recall-journal.js')
  const opts=llmFixture()
  const {root,pipeline}=setup(t,opts)
  const id=recallSelectionId(request.session.id,request.turnKey)
  const receipt={id,callState:'unknown',state:'unknown',requestedAt:Date.now()}
  const sentinel='private text must stay out of diagnostics'
  for(const extra of [{batches:[{callState:'completed',selectionRefs:[sentinel]}]},
    {batches:42},{omitted:[null,{slot:0,code:sentinel}]},{omitted:{}},{reasonCode:sentinel},{deferredSlots:[sentinel]}]){
    const source=Buffer.from(JSON.stringify({...receipt,...extra}))
    const clean=JSON.parse(sanitizeRecallSelectionBytes(source,id))
    assert.equal(clean.callState,'unknown')
    assert.ok(!JSON.stringify(clean).includes(sentinel))
    assert.equal(clean.batches,undefined)
    assert.equal(clean.omitted,undefined)
    assert.equal(clean.deferredSlots,undefined)
  }
  writeRecallSelection(root,receipt)
  const file=join(root,'recall','selection',id+'.json')
  writeFileSync(file,JSON.stringify({...receipt,omitted:{},batches:42,reasonCode:sentinel}))
  assert.equal(readRecallSelection(root,id).omitted,undefined)
  const reused=await pipeline.selectRecall(request)
  assert.equal(reused.reused,true)
  assert.equal(reused.callState,'unknown')
  assert.equal(reused.batches,undefined)
  assert.ok(!JSON.stringify(reused).includes(sentinel))
  assert.equal(opts.calls(),0)
})

test('property: descendants cannot escape missing intake, altered scope, revocation, broken range or parent links',async()=>{
  const {captureAuthority}=await import('../host/capture-journal.js')
  const sourceId='src_'+'f'.repeat(24)
  const id=i=>'cap_'+String(i).padStart(24,'0')
  const intake={id:'turn_'+'b'.repeat(24),sessionId:'original',projectKey:'project',createdAt:1,sourceIds:[sourceId]}
  const range=(from,to)=>({entries:[{sourceId,from,to}]})
  const rows=Array.from({length:18},(_,i)=>({...intake,createdAt:10+i,
    turnKey:i?id(i-1)+':c0':intake.id,id:id(i),segment:range(i,100-i),
    ...(i?{parentTaskId:id(i-1)}:{})}))
  const child=rows.at(-1)
  assert.equal(captureAuthority(child,rows,[intake]),intake)
  assert.equal(captureAuthority(child,rows,[]),null)
  for(const patch of [{noSave:true},{sourceIds:[]},{sessionId:'other'},{projectKey:'other'}])
    assert.equal(captureAuthority(child,rows,[{...intake,...patch}]),null)
  for(let i=0;i<rows.length;i++){
    const fail=[{revokedOnRestore:true},{parentTaskId:id(rows.length-1)},{sessionId:'other'},
      {projectKey:'other'},{sourceIds:[]},{segment:range(i,NaN)},{segment:range(i,i)}]
    if(i)fail.push({segment:range(i-2,100-i)},{segment:range(i,102-i)},{parentTaskId:undefined})
    for(const patch of fail){
      const copy=rows.with(i,{...rows[i],...patch})
      assert.equal(captureAuthority(copy.at(-1),copy,[intake]),null,'invalid ancestor at depth '+i)
    }
  }
})

test('property: initial cuts and completion splits preserve a short factual sentence at every interior position',async t=>{
  const {saveSource}=await import('../host/capture-journal.js')
  const {segmentSources}=await import('../host/capture.js')
  const {splitRanges,MIN_CONTINUATION_CHARS}=await import('../host/capture-budget.js')
  const {root}=setup(t)
  const sentences=['本项目的归档期限是 317 天，不能改成 31 天。','Dr. Iris enabled tool v1.12.3 for 95 days.','下一次提醒在周三 👩🏽‍💻，请不要在周一通知。']
  for(const [i,needle] of sentences.entries()){
    const prefix='甲'.repeat(1670)+'。'
    const text=prefix+needle+' '+'乙'.repeat(2900)
    const sourceId=saveSource(root,{sessionId:'test',messageId:'sentence-'+i,role:'user',text}).id
    for(let offset=1;offset<needle.length;offset++){
      const middle=prefix.length+offset
      const chunks=segmentSources(root,[{sourceId}],middle+64).flat()
      const to=middle*2
      const children=splitRanges([{sourceId,from:0,to}],()=>text)
      for(const [type,parts,length] of [['initial',chunks,text.length],['completion',children.flat(),to]]){
        const spans=parts.map(r=>text.slice(r.from,r.to))
        assert.equal(spans.join(''),text.slice(0,length))
        assert.equal(spans.filter(s=>s.includes(needle)).length,1,type+' split at '+offset)
        if(type==='completion')assert.ok(spans.every(s=>s.length>=MIN_CONTINUATION_CHARS))
      }
    }
  }
})

test('a fact across the actual prompt boundary is sent whole once and committed with matching source offsets',async t=>{
  const {readSource}=await import('../host/capture-journal.js')
  const fact='青苇归档的保留期限是 377 天。'
  const text='请记住。'+'段'.repeat(3922)+'。'+fact+'余'.repeat(1250)
  const seen=[]
  const llm={async *stream({messages}){
    const raw=messages[0].content[0].text.split('## 本次对话').at(-1)
    const id=raw.match(/\[(src_[a-f0-9]+)\]/u)?.[1]
    const hit=raw.includes(fact)
    seen.push(hit)
    const memories=hit?[{op:'ADD',scope:'project',kind:'fact',content:fact,confidence:.99,
      evidence:[id],quotes:[{sourceId:id,text:fact}]}]:[]
    yield {type:'text-delta',text:JSON.stringify({memories,complete:true})}
    yield {type:'finish',reason:{kind:'stop'}}
  }}
  const {root,store,pipeline}=setup(t,{ctx:{get:k=>k==='llm'?llm:null},
    config:resolveConfig({capture:{minTurnChars:0},extraction:{maxInputTokens:1000}})})
  captureTurn(pipeline,'edge',text)
  await pipeline.flush()
  assert.ok(seen.length>=2)
  assert.equal(seen.filter(Boolean).length,1)
  const rows=store.listAll()
  assert.equal(rows.length,1)
  assert.equal(rows[0].status,'active')
  const ref=rows[0].sourceRefs.find(r=>r.role==='user')
  assert.equal(readSource(root,ref.sourceId).text.slice(ref.from,ref.to),fact)
  assert.equal(readCaptureTasks(root).every(t=>t.attempts===1&&t.status==='done'),true)
})

test('a restart retains the original sentence layout after settings change, and keeps pre-upgrade splits intact',async t=>{
  const {readTurnIntakes,updateTurnIntake,writeCaptureTask,captureTaskIdOf}=await import('../host/capture-journal.js')
  const {segmentSources}=await import('../host/capture.js')
  const opts=llmFixture()
  for(const legacy of [false,true]){
    const config=resolveConfig({capture:{minTurnChars:0,automatic:false},extraction:{maxInputTokens:1000}})
    const {root,store,index,pipeline}=setup(t,{...opts,config})
    const text='甲'.repeat(3929)+'。'+'青苇归档的保留期限是 377 天。'+'乙'.repeat(4900)
    captureTurn(pipeline,'frozen-'+legacy,text)
    // Stop immediately after intake, before async scheduling.
    pipeline.dispose()
    const [intake]=readTurnIntakes(root).intakes
    assert.equal(intake.status,'pending')
    assert.equal(intake.segmentChars,4000)
    if(legacy)updateTurnIntake(root,intake.id,{segmentChars:undefined})
    const sources=intake.sourceIds.map(sourceId=>({sourceId}))
    const segments=segmentSources(root,sources,4000,!legacy)
    const clean=rows=>rows.map(({sourceId,from,to})=>({sourceId,from,to}))
    assert.equal(segments[0][0].to,legacy?3936:3930)
    const total=segments.length,entries=clean(segments[0])
    const sourceIds=entries.map(e=>e.sourceId)
    const id=captureTaskIdOf({sessionId:intake.sessionId,turnKey:intake.id,sourceIds,segmentIndex:0,total})
    const prior=writeCaptureTask(root,{id,sessionId:intake.sessionId,projectKey:intake.projectKey,turnKey:intake.id,sourceIds,
      status:'done',callState:'completed',attempts:1,segment:{entries,total,index:0,...(legacy?{}:{aligned:true})}})
    const resumed=new CapturePipeline({...opts,store,index,
      config:legacy?config:resolveConfig({capture:{minTurnChars:0,automatic:false},extraction:{maxInputTokens:18000}})})
    try{await resumed.resume()}finally{resumed.dispose()}
    const rows=readCaptureTasks(root).sort((a,b)=>a.segment.index-b.segment.index)
    assert.deepEqual(rows[0],prior)
    assert.deepEqual(rows.map(row=>row.segment.entries),segments.map(clean))
    assert.ok(rows.slice(1).every(row=>row.status==='pending'&&row.attempts===0))
  }
  assert.equal(opts.calls(),0)
})
