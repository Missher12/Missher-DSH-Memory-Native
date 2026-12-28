import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Engine} from '../../bridge/process.js'
const runtime=process.env.MEMORY_TEST_ORT
const sourceDir=process.env.MEMORY_TEST_E5
assert(runtime && sourceDir, 'Provide MEMORY_TEST_ORT and MEMORY_TEST_E5')
test('offline E5 from panel through native retrieval and revocation',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'vec-')
 let e=new Engine({dataDir,semantic:{runtime}});t.after(()=>e.close())
 const session={id:'a',cwd:'/tmp/vector'}
 const panel=(method,input)=>e.request('panel',{method,input,session})
 const model=action=>panel('semanticModel',{action,sourceDir})
 const question=cwd=>e.request('recall',{messages:[{role:'user',content:'下雨天出门要带什么？'}],session:{id:'b',cwd}})
 const {projectKey}=await e.request('save',{session,event:'1',id:'a',content:'外面雨很大，出门请带伞。'})
 await e.request('save',{session,event:'2',id:'b',content:'项目默认使用 SQLite。'})
 assert.equal((await question(session.cwd)).block,'')
 await model('import')
 for(let n=0;n<120;n++){
  const info=await model('status')
  if(info.state==='ready'&&info.indexed===2)break
  assert.notEqual(info.state,'failed',JSON.stringify(info))
  await delay(150)
 }
 assert.equal((await model('status')).indexed,2)
 const r=await question(session.cwd)
 assert.match(r.block,/带伞/);assert.equal(r.report.questions[0].injected[0].provenance,'semantic')
 // Ask first after reopening. Polling model status here would hide a
 // cold miss even though the previous engine completed the entire index.
 await e.close()
 e=new Engine({dataDir,semantic:{runtime}})
 const cold=await question(session.cwd)
 assert.match(cold.block,/带伞/)
 assert.equal(cold.report.questions[0].injected[0].provenance,'semantic')
 assert.equal(cold.report.questions[0].injected[0].verified,true)
 assert.equal(cold.report.questions[0].semanticSkipped,undefined)
 assert.equal((await model('status')).state,'ready')
 assert.equal((await question('/tmp/other')).block,'')
 await panel('removeMemory',{id:'a',projectKey,scope:'project'})
 assert.equal((await question(session.cwd)).block,'')
 // Each question writes a receipt. Keep traffic flowing while a fresh
 // passage is waiting for E5, then revoke it without an idle interval.
 await e.request('save',{session,event:'3',id:'c',content:'外面雨很大，出门请带伞。'})
 let hit=false
 for(let i=0;i<32;i++){
  const live={id:'busy-'+i,cwd:session.cwd}
  const next=await e.request('recall',{host:true,messages:[{role:'user',id:'fresh',seq:2,content:'下雨天出门要带什么？'}],session:live})
  await e.request('event',{session:live,type:'turn/end',seq:4,data:{reason:{kind:'completed'}}})
  if(next.block){
   assert.match(next.block,/带伞/)
   assert.equal(next.report.questions[0].injected[0].provenance,'semantic')
   assert.equal(next.report.questions[0].injected[0].verified,true)
   const stats=await e.request('panel',{method:'stats',session:live,input:{sessionId:live.id,sessionOnly:true}})
   assert.equal(stats.lastRecall?.outcome,'completed')
   assert.equal(stats.lastRecall?.turnKey,'id:fresh')
   assert.equal(stats.lastRecall?.questions[0].injected[0].provenance,'semantic')
   assert.equal(stats.contextUsage.items,1)
   assert.equal(stats.contextUsage.tokens,next.report.contextUsage.tokens)
   assert(stats.contextUsage.tokens>0)
   hit=true
   break
  }
  await delay(120)
 }
 assert(hit,'freshly saved passage unavailable under continuous lookups')
 assert.equal((await model('status')).indexed,2)
 await panel('removeMemory',{id:'c',projectKey,scope:'project'})
 for(let i=0;i<3;i++)assert.equal((await question(session.cwd)).block,'')
 assert.equal((await model('status')).indexed,1)
 await model('cancel')
 assert.equal((await model('status')).state,'idle')
 await e.close()
 e=new Engine({dataDir,semantic:{runtime}})
 assert.equal((await question(session.cwd)).block,'')
 assert.equal((await model('status')).state,'idle','user pause must survive restart')
})
