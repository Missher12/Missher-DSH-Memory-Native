import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync,readdirSync,symlinkSync} from 'node:fs'
import {Engine} from '../../bridge/process.js'
import {pathToFileURL} from 'node:url'
assert(process.env.MEMORY_TEST_V2, 'Provide MEMORY_TEST_V2')
const old=pathToFileURL((process.env.MEMORY_TEST_V2)+'/host/').href
const {readSource,readCaptureTasks,readRecallSource,recallTaskLookup}=await import(old+'capture-journal.js')
const {readRevocationLedger}=await import(old+'revocation-ledger.js')
const {createSessionPolicy}=await import(old+'memory-insights.js')
const {readKnowledgeSnapshot}=await import(old+'knowledge.js')
const dir=()=>mkdtempSync(process.env.TMPDIR+'back-')
const digest=v=>createHash('sha256').update(v).digest('hex')
const session={id:'legacy-中',cwd:'/tmp/rollback-lab'}
const owner=digest('explicit-standalone-directory')
test('rollback reopens compressed sources, policies, journal, knowledge and tombstones in v2 and v3',async t=>{
 const dataDir=dir(),dest=dir()
 const original=JSON.stringify({injectMaxTokens:4200,futureKey:{v:77}})
 writeFileSync(dataDir+'/settings.json',original)
 const e=new Engine({dataDir});t.after(()=>e.close())
 const panel=(method,input={})=>e.request('panel',{session,method,input})
 const text='请记住，桥梁项目复盘在周三📚。'
 for(const [type,data] of [['user/message',{id:'m',content:text}],['turn/end',{reason:{kind:'completed'}}]])
  await e.request('event',{type,session,data})
 const job=await e.request('poll'),sourceId=job.prompt.match(/src_[a-f0-9]+/)[0]
 await assert.rejects(e.request('rollback',{dest}),/in flight/)
 await e.request('settle',{id:job.id,text:JSON.stringify({complete:true,memories:[{content:text,quotes:[{sourceId,text}],confidence:1}]})})
 const {projectKey}=await e.request('save',{session,id:'mem_deleted',content:'待删除',event:'forget'})
 const ref={projectKey,id:'mem_deleted',scope:'project'}
 await panel('removeMemory',ref);await panel('purgeMemory',ref)
 const note=(await panel('list',{projectKey})).items[0]
 await panel('knowledgePromote',{...ref,id:note.id})
 await panel('sessionMemory',{sessionId:session.id,read:false,write:false})
 await panel('updateSettings',{changes:{injectMaxTokens:6500}})
 const out=await e.request('rollback',{dest})
 assert.equal(out.revisions,1)
 assert.equal(readFileSync(dataDir+'/settings.json','utf8'),original)
 assert.equal(JSON.parse(readFileSync(out.root+'/settings.json')).futureKey.v,77)
 assert.deepEqual(createSessionPolicy(out.root,owner).get(session.id),{read:false,write:false})
 assert.equal(readSource(out.root,sourceId).text,text)
 const task=readCaptureTasks(out.root).find(v=>v.sourceIds.includes(sourceId))
 assert.equal(task.status,'done')
 assert.equal(readRecallSource(out.root,sourceId,task.id,projectKey,recallTaskLookup(out.root)).source.text,text)
 assert.equal(readRevocationLedger(out.root).records.size,1)
 assert.equal(readKnowledgeSnapshot(out.root,note.id+'.md').title,text)
 await assert.rejects(e.request('rollback',{dest}))
 for(const root of [out.root,out.snapshot]){
   const b=new Engine({dataDir:root});t.after(()=>b.close())
   const stats=await b.request('panel',{method:'stats'})
   assert.equal(stats.total,1);assert.equal(stats.injectMaxTokens,6500)
   assert.equal((await b.request('panel',{method:'knowledgeList'})).total,1)
   assert.equal(await b.request('poll'),null)
   await assert.rejects(b.request('save',{session,id:ref.id,content:'不可复活',event:'again'}))
 }
})
test('no partial export on source drift or unsafe target',async t=>{
 const dataDir=dir(),dest=dir(),other=dir()
 writeFileSync(dataDir+'/settings.json','{}')
 const e=new Engine({dataDir});t.after(()=>e.close())
 await e.request('panel',{method:'stats'})
 symlinkSync(dest,other+'/link')
 await assert.rejects(e.request('rollback',{dest:other+'/link'}))
 writeFileSync(dataDir+'/settings.json','{"injectMaxTokens":4000}')
 await assert.rejects(e.request('rollback',{dest}),/legacy changed/)
 assert.deepEqual(readdirSync(dest),[])
})
