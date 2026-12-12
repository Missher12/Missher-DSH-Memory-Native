import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../host/store.js'
import { createReviewIndex, captureTimings, createSessionPolicy } from '../host/memory-insights.js'

test('review groups are scoped, compact, resumable, non-destructive and invalidated by edits',async t=>{
  const root=mkdtempSync(join(tmpdir(),'memory-insights-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=new MemoryStore({root}).open(),index=createReviewIndex(store)
  const key='a'.repeat(64), other='b'.repeat(64)
  let now=Date.now()
  const write=(id,content,fields={})=>store.write({id:'mem_'+id,content,scope:'project',projectKey:key,kind:'decision',topic:'网关',confidence:.97,...fields})
  write('primary','网关端口是 4731。')
  write('second','网关端口是 4731。',{status:'candidate'})
  write('variant','网关端口是 8054。',{status:'candidate'})
  write('past','网关端口是 5314。',{validTo:now-500})
  write('other','网关端口是 4731。',{projectKey:other})
  for (const n of [1,2,3]) {
    write('serial'+n,'第'+n+'号模拟项目记录，处理顺序单独核对。')
    write('code'+n,'用户 ID '+n+' 已完成签到。')
    write('date'+n,'2026 年 6 月 '+n+' 日，预定会议室 7。')
  }
  const before=JSON.stringify(store.listAll())
  await index.organize(()=>false)
  assert.ok(index.dirty)
  await index.organize(()=>true)
  const summary=await index.read(now+8*86400000)
  assert.equal(summary.candidates,2)
  assert.equal(summary.ages[1],2)
  assert.equal(summary.expired,1)
  assert.equal(summary.duplicates,1)
  assert.equal(summary.conflicts,1)
  assert.equal(JSON.stringify(store.listAll()),before)
  assert.ok(!JSON.stringify(summary).includes('4731'))
  write('another','新规则决定。',{status:'candidate'})
  assert.ok(index.dirty)
  assert.equal((await index.read(now)).candidates,3)
  index.dispose()
})
test('timings skip parents, retries, negative clocks and pending calls',()=>{
  const good={status:'done',attempts:1,createdAt:100,lastCallAt:110,resultReceivedAt:150,parsedAt:153,completedAt:159}
  const data=captureTimings([good,{...good,attempts:2},{...good,status:'running'},{...good,continuationTaskIds:['a']},{...good,lastCallAt:88}])
  for(const [key,value] of Object.entries({queue:10,model:40,parse:3,apply:6,total:59}))assert.deepEqual(data[key],{count:1,p50:value,p95:value})
})
test('session policy is private, defaults on, validated and isolated by profile',()=>{
 const root=mkdtempSync(join(tmpdir(),'memory-policy-'))
 try{
  const a=createSessionPolicy(root,'one'),b=createSessionPolicy(root,'two')
  assert.deepEqual(a.get('s'),{read:true,write:true})
  a.set('s',{write:false})
  assert.equal(a.get('s').write,false)
  assert.equal(b.get('s').write,true)
  assert.throws(()=>a.set('s',{write:'yes'}))
  assert.equal(createSessionPolicy(root,'one').get('s').write,false)
 }finally{rmSync(root,{recursive:true,force:true})}
})


test('resuming writes does not turn earlier private messages into a source for a later bare remember',t=>{
  const root=mkdtempSync(join(tmpdir(),'memory-paused-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const controls=createSessionPolicy(root,'one')
  controls.set('x',{write:false})
  const before=Date.now()-1
  controls.set('x',{write:true})
  controls.set('x',{read:false})
  const reopened=createSessionPolicy(root,'one')
  assert.equal(reopened.allowsHistory('x',before),false)
  assert.equal(reopened.allowsHistory('x',undefined),false)
  assert.equal(reopened.allowsHistory('x',Date.now()+1),true)
  assert.equal(reopened.allowsHistory('y',undefined),true)
})
