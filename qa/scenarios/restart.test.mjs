import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs'
import {Engine} from '../../bridge/process.js'
const hash=t=>createHash('sha256').update(t).digest('hex')
const session={id:'s1',cwd:'/tmp/qa'},content='请记住，蓝色手册每周三在馆内归档。'
async function send(e,id){
 for(const [type,data] of [['user/message',{id,content}],['turn/end',{reason:{kind:'completed'}}]])
  await e.request('event',{session,type,data})
}
test('owner-bound v2 policies survive import, broken policies deny both directions',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'policy-')
 mkdirSync(dataDir+'/session-policy')
 const owner=hash('explicit-standalone-directory')
 for(const [id,raw] of [['s1','{"read":false,"write":false}'],['s2','{']]){
  writeFileSync(dataDir+'/session-policy/'+hash(JSON.stringify([owner,id]))+'.json',raw)
 }
 const e=new Engine({dataDir});t.after(()=>e.close())
 await send(e,'1')
 assert.equal(await e.request('poll'),null)
 for(const id of ['s1','s2']){
  const p=await e.request('panel',{session:{...session,id},method:'sessionMemory',input:{sessionId:id}})
  assert.equal(p.read,false);assert.equal(p.write,false)
 }
})
test('a concurrent observer cannot steal a dispatch, orphaned calls require explicit recovery',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'retry-')
 const start=()=>new Engine({dataDir,capture:{autoRetry:true}})
 let e=start(),observer=start()
 t.after(async()=>{await e.close();await observer.close()})
 const tasks=async()=>(await observer.request('panel',{method:'captureStatus'})).tasks
 await send(e,'2')
 const first=await e.request('poll')
 assert(first?.id)
 assert.equal((await tasks())[0].status,'running')
 assert.equal(await observer.request('poll'),null)
 await e.close()
 await observer.close();observer=start()
 const [r]=await tasks()
 assert.equal(r.status,'unknown');assert.equal(r.recovery.requiresConfirmation,true)
 assert.equal(await observer.request('poll'),null)
 const retry=input=>observer.request('panel',{method:'captureRetry',input:{taskId:r.id,expectedRevision:r.revision,...input}})
 await assert.rejects(retry({}));await assert.rejects(retry({confirmUnknown:true,localOnly:true}))
 await retry({confirmUnknown:true})
 await assert.rejects(retry({confirmUnknown:true}))
 const second=await observer.request('poll')
 assert(second.id!==first.id)
 await observer.request('panel',{method:'sessionMemory',session,input:{sessionId:'s1',write:false}})
 const sourceId=second.prompt.match(/src_[a-f0-9]+/)[0]
 await observer.request('settle',{id:second.id,text:JSON.stringify({complete:true,memories:[{content,quotes:[{sourceId,text:content}]}]})})
 assert.equal((await observer.request('panel',{method:'stats'})).total,0)
})
test('malformed or mismatched extraction is not counted as done',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'partial-')
 const e=new Engine({dataDir});t.after(()=>e.close())
 await send(e,'3')
 const job=await e.request('poll')
 await e.request('settle',{id:job.id,text:'{"complete":true,"memories":['})
 const [r]=(await e.request('panel',{method:'captureStatus'})).tasks
 assert.equal(r.status,'partial');assert.equal(r.recovery.eligible,true)
})
