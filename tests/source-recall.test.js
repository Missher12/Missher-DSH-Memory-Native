import assert from 'node:assert/strict'
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { apply } from '../index.js'
import { saveSource,writeCaptureTask,updateCaptureTask } from '../host/capture-journal.js'
import { projectIdentity } from '../host/paths.js'
import { MemoryStore } from '../host/store.js'

test('production recall can fill a missing reason only from a live, verified project quote', async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-source-recall-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const cwd=join(root,'A'),key=projectIdentity(cwd).key,scopes=[{scope:'project',projectKey:key}]
  const text='星湾快照改到 02:48，因为午夜会撞上琥珀巡检。'
  const source=saveSource(root,{sessionId:'qa-source',messageId:'msg',sourceKind:'user',role:'user',text,projectKey:key})
  const task='cap_441122334411223344112233'
  writeCaptureTask(root,{id:task,projectKey:key,sessionId:'qa-source',sourceIds:[source.id],
    segment:{entries:[{sourceId:source.id,from:0,to:text.length}]},status:'done'})
  const store=new MemoryStore({root}).open()
  const attrs={scope:'project',projectKey:key,kind:'fact',confidence:.95,evidenceRole:'user',captureTaskId:task,
    sourceRefs:[{sessionId:'qa-source',messageId:'msg',sourceId:source.id,sourceKind:'user',role:'user',from:0,to:text.length,excerpt:text}]}
  const a=store.write({...attrs,content:'星湾快照当前定在 02:48',captureKey:task+':0:x'})
  const b=store.write({...attrs,content:'星湾快照已经调整过一次',captureKey:task+':1:y'})
  assert.ok(a.ok && b.ok)
  updateCaptureTask(root,task,{sourceGrants:[a.record,b.record].map(record=>({
    id:record.id,revision:record.revision,hash:record.contentHash,sourceId:source.id,from:0,to:text.length}))})
  const handlers={},cleanups=[],trace=[]
  apply({get:()=>undefined,on:(k,v)=>{handlers[k]=v},effect:f=>{const d=f();if(typeof d==='function')cleanups.push(d)},logger:{warn(){},debug(){}}},
    {dataDir:root,capture:{enabled:false},maintenance:{enabled:false}},{recallObserver:e=>trace.push(e)})
  t.after(()=>cleanups.reverse().forEach(fn=>fn()))
  async function ask(dir){
    const m={role:'user',source:{kind:'user'},content:'星湾快照几点执行、为什么改？'}
    const r=await handlers['agent/pre-step']({agent:{session:{header:{cwd:dir}}},messages:[m]},async()=>({kind:'enter',messages:[m]}))
    return r.messages.filter(m=>m.source?.kind==='memory').flatMap(m=>m.content.map(b=>b.text)).join(' ')
  }
  assert.match(await ask(cwd),/琥珀巡检/);assert.ok(trace.some(e=>e.phase==='source'&&e.detail==='reason'))
  assert.doesNotMatch(await ask(join(root,'B')),/琥珀巡检|02:48/)
  store.remove(a.record.id,scopes)
  store.purge(a.record.id,scopes)
  assert.doesNotMatch(await ask(cwd),/琥珀巡检/,'a sibling referencing the same source cannot revive a purged fact')
})

test('a changed source cannot keep a person handoff relation alive', async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-source-relation-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const cwd=join(root,'A'),key=projectIdentity(cwd).key
  const owner='青岩项目的负责人是林青。',handoff='林青请假时，交付值班由周岚接手。',text=`${owner}\n${handoff}`
  const source=saveSource(root,{sessionId:'relation-source',messageId:'relation-message',sourceKind:'user',role:'user',text,projectKey:key})
  const task='cap_552233445522334455223344'
  writeCaptureTask(root,{id:task,projectKey:key,sessionId:'relation-source',sourceIds:[source.id],
    segment:{entries:[{sourceId:source.id,from:0,to:text.length}]},status:'done'})
  const store=new MemoryStore({root}).open()
  const write=(id,content,excerpt,offset,captureIndex)=>store.write({kind:'fact',scope:'project',projectKey:key,confidence:.95,
    content,evidenceRole:'user',captureTaskId:task,captureKey:`${task}:${captureIndex}:relation`,
    sourceRefs:[{sessionId:'relation-source',messageId:'relation-message',sourceId:source.id,sourceKind:'user',role:'user',
      from:offset,to:offset+excerpt.length,excerpt}]})
  const ownerRecord=write('mem_relation_owner',owner,owner,0,0)
  const handoffOffset=text.indexOf(handoff)
  const handoffRecord=write('mem_relation_handoff',handoff,handoff,handoffOffset,1)
  assert.ok(ownerRecord.ok && handoffRecord.ok)
  updateCaptureTask(root,task,{sourceGrants:[ownerRecord.record,handoffRecord.record].map(record=>({
    id:record.id,revision:record.revision,hash:record.contentHash,sourceId:source.id,
    from:record.sourceRefs[0].from,to:record.sourceRefs[0].to,
  }))})
  const handlers={},cleanups=[]
  apply({get:()=>undefined,on:(name,handler)=>{handlers[name]=handler;return()=>{}},effect:factory=>{const cleanup=factory();if(typeof cleanup==='function')cleanups.push(cleanup)},logger:{warn(){},debug(){}}},
    {dataDir:root,capture:{enabled:false},maintenance:{enabled:false}})
  t.after(()=>cleanups.reverse().forEach(fn=>fn()))
  async function ask(){
    const message={role:'user',source:{kind:'user'},content:'青岩项目的负责人是谁，他请假时谁接手？'}
    const result=await handlers['agent/pre-step']({agent:{session:{header:{cwd}}},messages:[message]},async()=>({kind:'enter',messages:[message]}))
    return result.messages.filter(item=>item.source?.kind==='memory').flatMap(item=>item.content.map(block=>block.text)).join(' ')
  }
  assert.match(await ask(),/林青/u)
  assert.match(await ask(),/周岚/u)
  writeFileSync(join(root,'capture','sources',`${source.id}.json`),'{}\n')
  assert.doesNotMatch(await ask(),/周岚/u)
})

test('past file constraints require co-located user grants, even for two records in one capture', async t => {
  for (const scenario of ['shared', 'different message', 'revoked', 'negative']) {
    const root = mkdtempSync(join(tmpdir(), 'task-join-'))
    t.after(() => rmSync(root,{recursive:true,force:true}))
    const cwd = join(root,'A'), projectKey = projectIdentity(cwd).key
    const task = 'cap_718294647890143686233523', sessionId = 'prior-task'
    const clauses = ['帮我修复支付模块，订单存在空值。', (scenario === 'negative' ? '不得' : '') + '直接改 src/payment.js，保持测试文件不变。']
    const sources = (scenario === 'different message' ? clauses : [clauses.join('')]).map((text,i) => ({
      text, messageId: 'msg'+i, id: saveSource(root,{sessionId,messageId:'msg'+i,sourceKind:'user',role:'user',text,projectKey}).id,
    }))
    writeCaptureTask(root, {id:task,projectKey,sessionId,sourceIds:sources.map(s => s.id),
      segment:{entries:sources.map(s => ({sourceId:s.id,from:0,to:s.text.length}))},status:'done'})
    const store = new MemoryStore({root}).open()
    const grants = clauses.map((excerpt,i) => {
      const s = sources[i] ?? sources[0], from = s.text.indexOf(excerpt), to = from + excerpt.length
      const r = store.write({scope:'project',projectKey,kind:'fact',confidence:.98,evidenceRole:'user',captureTaskId:task,
        captureKey:task+':'+i+':check',content:i ? '该任务只改 src/payment.js。' : '支付模块需处理订单空值。',
        sourceRefs:[{sessionId,messageId:s.messageId,sourceId:s.id,sourceKind:'user',role:'user',from,to,excerpt}]})
      assert.ok(r.ok)
      return {id:r.record.id,revision:r.record.revision,hash:r.record.contentHash,sourceId:s.id,from,to}
    })
    updateCaptureTask(root, task, {sourceGrants:scenario === 'revoked' ? grants.slice(0,1) : grants})
    const handlers = {}, cleanups = []
    apply({get:()=>undefined,on:(k,v)=>{handlers[k]=v},effect:f=>{const d=f();if(typeof d==='function')cleanups.push(d)},logger:{warn(){},debug(){}}},
      {dataDir:root,capture:{enabled:false},maintenance:{enabled:false},obsidian:{autoSync:false}},{semantic:{enabled:false}})
    t.after(()=>cleanups.reverse().forEach(fn=>fn()))
    const messages = [{role:'user',source:{kind:'user'},content:'上次支付模块修复时，约定只能修改哪个源文件？'}]
    const result = await handlers['agent/pre-step']({agent:{session:{id:'other',header:{cwd}}},messages},async()=>({kind:'enter',messages}))
    const block = result.messages.filter(m=>m.source?.kind==='memory').flatMap(m=>m.content.map(b=>b.text)).join(' ')
    assert.equal(block.includes('src/payment.js'), scenario === 'shared', scenario)
  }
})
