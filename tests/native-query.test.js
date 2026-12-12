import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryIndex } from '../host/search.js'
import { MemoryStore } from '../host/store.js'
import { temporaryRoot } from './temporary-root.js'
import { buildRecord } from '../host/records.js'

const projectKey = 'native-test', scope = { scope:'project', projectKey }
function fixtures(count) {
  return Array.from({length:count}, (_,i) => buildRecord({
    ...scope, status:'active', kind:'fact', confidence:.94, topic:'分组'+(i%13),
    content:'不同项目的备份快照校验记录 version '+i+' '+('记录'.repeat(i%5)),
  }, {id:'mem_native_'+i, now:1700000000000+(i*47)%193}).record)
}
test('broad native scoring matches JS bit for bit across edits, deletion, ties and restore', () => {
  const rows=fixtures(2304)
  const js=new MemoryIndex().rebuild(rows)
  const native=new MemoryIndex({accelerateRebuild:true}).rebuild(rows)
  for (let i=0;i<24;i++) {
    if (i===8) native.restore(native.snapshot())
    const query='快照备份校验记录 version '+i
    const options={projectKey,limit:23,offset:23*(i%4),now:1700000100000,
      topic:i%4===0?'分组2':null, statuses:i%2?['active','candidate']:['active']}
    assert.deepEqual(native.searchPage(query,options),js.searchPage(query,options))
    const eligible = r=>!r.id.endsWith('9')
    assert.deepEqual(native.search(query,{...options,eligible}),js.search(query,{...options,eligible}))
    for(const index of [js,native]) {
      index.remove(rows[i].id)
      index.upsert({...rows[i+400],content:'快照审核 '+i,revision:2,status:i%3?'active':'candidate'})
    }
  }
  assert.ok(native.queryMetrics.rustScores>=24)
  assert.equal(native.queryMetrics.fallbacks,0)
  assert.equal(js.queryMetrics.rustScores,0)
})
test('native order preserves insertion ties and provisional reads across writes',t=>{
  const store=new MemoryStore({root:temporaryRoot(t,'native-sort-'),clock:()=>1700000010000}).open()
  store.appendBatch(fixtures(2304))
  function check() {
    const rows=Array.from(store.recordsInScope('project',projectKey)).sort((a,b)=>b.updatedAt-a.updatedAt)
    const ids=rows=>rows.map(r=>r.id)
    assert.deepEqual(ids(store.list('project',projectKey,{includeDeleted:true})),ids(rows))
    assert.deepEqual(ids(store.list('project',projectKey,{limit:80})),ids(rows.filter(r=>r.status!=='deleted').slice(0,80)))
  }
  check()
  assert.ok(store.orderMetrics.rustSorts>0)
  const original=store.orderedView('project',projectKey).rows
  const oldFirst=original[0]
  for (const i of [33,19,2000,11,19]) {
    store.update('mem_native_'+i,{topic:'新主题'},[scope])
    check()
  }
  assert.equal(original[0],oldFirst)
  assert.equal(store.orderMetrics.promoted,1,'equal timestamps require stable insertion order')
  store.remove('mem_native_33',[scope])
  check()
  store.compact('project',projectKey)
  check()
})

test('dense ranks preserve grants, full counts, expiry and clock rewind with repeated IDs',()=>{
  const now=1700000100000
  const rows=fixtures(1800).map((r,i)=>({...r, updatedAt:now-i%4,
    status:i%4===1?'candidate':'active', projectKey:i%6===1?'other':projectKey,
    validFrom:i%3===0?now+1:null,validTo:i%5===0?now+2:null,
    topic:['__proto__','constructor','研发',null][i%4]}))
  rows.push({...rows[44],projectKey:'other'})
  const ref=new MemoryIndex().rebuild(rows)
  const native=new MemoryIndex({accelerateRebuild:true}).rebuild(rows)
  for (let i=0;i<40;i++) {
    const q='每日项目快照校验记录 '+(i%5)
    const opts={projectKey:i%7===0?'other':projectKey,now:now+[0,1,2,3,0,-1][i%6],
      limit:11,offset:(i%3)*11,statuses:['candidate','active'],
      kinds:i%3===2?['fact']:null,topic:i%4===3?'__proto__':null}
    assert.deepEqual(native.searchPage(q,opts),ref.searchPage(q,opts))
    const grant=r=>r.id.endsWith(String(i%10))
    assert.deepEqual(native.search(q,{...opts,acceptRanked:grant}),ref.search(q,{...opts,acceptRanked:grant}))
    if (i===19) for (const idx of [ref,native]) idx.remove(rows[20].id)
  }
  assert.ok(native.queryMetrics.rustRanks>0)
  assert.equal(native.queryMetrics.fallbacks,0)
})

test('cache shortcuts preserve current evidence, recent pages and edited rows across cache formats',async t=>{
  const {SourceCandidateIndex}=await import('../host/source-index.js')
  const {packRecords,unpackRecords,hotRecord}=await import('../host/cache-records.js')
  const origin=temporaryRoot(t,'origin-')
  const store=new MemoryStore({root:origin}).open()
  const rows=fixtures(1040)
  const excerpt='北梭机房每周日封存快照。'
  const {saveSource}=await import('../host/capture-journal.js')
  const {id}=saveSource(origin,{sessionId:'previous',messageId:'prior',projectKey,text:excerpt,
    role:'user',sourceKind:'user',eventTime:1700000000000})
  rows[13]={...rows[13],evidenceRole:'user',quoted:false,captureTaskId:'cap_x',captureKey:'cap_x:0:a',
    sourceRefs:[{role:'user',sourceKind:'user',sourceId:id,from:0,to:excerpt.length,excerpt}]}
  rows[47]={...rows[47],status:'deleted'}
  store.appendBatch(rows)
  const packed=packRecords(store.snapshot(),new MemoryIndex().rebuild(rows).snapshot(),{records:[],total:0})
  const ids=xs=>xs.map(x=>x.id)
  for (const legacy of [false,true]) {
    const root=origin
    const data={...packed,records:{...packed.records}}
    if(legacy) delete data.records.flags
    const target=new MemoryStore({root}).open().restore(unpackRecords(data).scopes)
    const source=new SourceCandidateIndex(target)
    const query=()=>source.search('北梭机房',{projectKey}).map(x=>x.record.id)
    assert.deepEqual(query(),[rows[13].id])
    for(const limit of [1,80,11,256]) {
      assert.deepEqual(ids(target.list('project',projectKey,{limit})),ids(store.list('project',projectKey,{limit})))
    }
    if(!legacy)assert.equal(typeof hotRecord(target.find(rows[33].id,[scope])).content,'symbol')
    const state=target.snapshot().get('project:'+projectKey)
    state.records.set(rows[13].id,{...rows[13],status:'deleted'})
    state.records.set(rows[21].id,{...rows[21],updatedAt:1900000000000})
    target.restore(target.snapshot())
    assert.deepEqual(query(),[])
    assert.equal(target.list('project',projectKey,{limit:2})[0].id,rows[21].id)
  }
})

test('numeric WASM failure preserves the JS sort and disables truncated output',async t=>{
  const {newestRows,scorePacked}=await import('../host/lexical-rebuild.js?trap')
  const instance=WebAssembly.Instance
  t.mock.method(WebAssembly,'Instance',function(module){
    const exports=new instance(module).exports
    return {exports:{...exports,numeric_prepare(){throw new WebAssembly.RuntimeError('forced')}}}
  })
  const metrics={fallbacks:0}
  const rows=Array.from({length:800},(_,i)=>i)
  assert.deepEqual(newestRows(rows,x=>x,metrics,4),[799,798,797,796])
  assert.equal(scorePacked([{termId:0}],{offsets:[0,6000]},new Array(6000),1,metrics),null)
  assert.equal(metrics.fallbacks,2)
})
