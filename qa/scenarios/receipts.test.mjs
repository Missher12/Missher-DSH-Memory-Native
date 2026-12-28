import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {Engine} from '../../bridge/process.js'
test('durable extraction and idempotent replay with host authorization',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'db-'),session={id:'x',cwd:'/tmp/one'}
 const config={dataDir,capture:{minTurnChars:1,autoRetry:true}}
 let e=new Engine(config);t.after(()=>e.close())
 const text='已经确认河岸计划的归档期限是 378 天。'
 async function turn(msg,id){
  for(const [type,data] of [['user/message',{id,content:msg}],['turn/end',{reason:{kind:'completed'}}]])
    await e.request('event',{session,type,data})
 }
 await turn('不要保存本次对话。'+text,'omit')
 assert.equal(await e.request('poll'),null)
 await turn(text,'one')
 const job=await e.request('poll')
 assert.ok(job?.prompt.includes(text))
 const sourceId=job.prompt.match(/src_[a-f0-9]+/)[0]
 const outcome={id:job.id,text:JSON.stringify({complete:true,memories:[{kind:'decision',content:text,quotes:[{sourceId,text}],evidence:[sourceId],confidence:.98}]})}
 await e.request('settle',outcome)
 await e.close();e=new Engine(config)
 await e.request('settle',outcome)
 await turn(text,'one')
 assert.equal(await e.request('poll'),null)
 assert.equal((await e.request('panel',{method:'stats'})).total,1)
})
test('session selection stays bound to event; isolated transport cannot bill it',async t=>{
 const {dispatch}=await import('../../bridge/host.js')
 const e=new Engine({dataDir:mkdtempSync(process.env.TMPDIR+'no-bill-')});t.after(()=>e.close())
 const session={id:'s1',cwd:'/tmp/route'}
 await e.request('event',{session,type:'user/message',selection:{provider:'test-only',model:'blocked'},data:{id:'msg',content:'请记住，项目每周一归档。'}})
 await e.request('event',{session,type:'turn/end',data:{reason:{kind:'completed'}}})
 const request=await e.request('poll',{selection:{provider:'test-default',model:'other'}})
 assert.equal(request.provider,'test-only')
 assert.equal(request.model,'blocked')
 let attempted=0
 const result=await dispatch({stream(){attempted++}},request)
 assert(result.notSent);assert.equal(attempted,0)
})
