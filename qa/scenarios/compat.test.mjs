import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {Engine} from '../../bridge/process.js'

function instance(t){
 const dataDir=mkdtempSync(process.env.TMPDIR+'compat-')
 const original='{"captureEnabled":false,"obsidianAutoSync":false}'
 writeFileSync(dataDir+'/settings.json',original)
 let e=new Engine({dataDir})
 const session={id:'compat',cwd:'/tmp/entry'}
 t.after(async()=>{
  await e.close()
  assert.equal(readFileSync(dataDir+'/settings.json','utf8'),original)
 })
 return {dataDir,session,panel:(method,input={})=>e.request('panel',{session,method,input}),
  send:(op,input)=>e.request(op,{...input,session}),reopen:async()=>{await e.close();e=new Engine({dataDir})}}
}
test('private turns preserve the durable report and stale events cannot finalize a later turn',async t=>{
 const {session,dataDir,panel,send,reopen}=instance(t)
 await send('save',{id:'mem_handoff',event:'init',content:'青岚快照每天04:20执行，保留47天。'})
 const read=()=>panel('stats',{sessionId:session.id,sessionOnly:true})
 for(const n of [1,3,8]){
  const seq=10*n
  const ask=async(id,k,tail='')=>send('recall',{host:true,messages:[
   {role:'user',id,seq:k,content:'青岚快照每天几点执行？'+tail},
   {role:'user',content:[]}]})
  const end=seq=>send('event',{type:'turn/end',seq,data:{reason:{kind:'completed'}}})
  assert.match((await ask('keep'+n,seq)).block,/04:20/)
  await end(seq-1)
  assert.equal((await read()).lastRecall.outcome,'pending')
  await end(seq+3)
  const saved=await read()
  assert.match((await ask('private'+n,seq+4,'不要保存这一轮问答。')).block,/04:20/)
  await end(seq+6)
  await reopen()
  assert.equal((await read()).lastRecall.turnKey,'id:keep'+n)
  assert.deepEqual((await read()).contextUsage,saved.contextUsage)
  assert.equal(existsSync(dataDir+'/recall-reports'),false)
 }
})
test('retention answers match the requested duration, not incidental clock digits',async t=>{
 const {session,send,panel,reopen}=instance(t)
 const read=()=>panel('stats',{sessionId:session.id,sessionOnly:true})
 await send('save',{id:'mem_plan',event:'seed',content:'青岚快照每天04:20执行，保留47天。'})
 for(const [n,[answer,outcome]] of ['青岚快照保留47天。','47 天。','04:20执行。','147天','保留47天，纠正为48天','47小时','并非47天'].map((v,n)=>[v,n<2?'covered':'unverified']).entries()){
  const seq=n*10+1
  const {block}=await send('recall',{messages:[{role:'user',id:'q'+n,content:'青岚快照保留多久？',seq}],host:true})
  assert.match(block,/47天/)
  await send('event',{type:'assistant/message',seq,data:{message:{role:'assistant',source:{kind:'assistant'},content:answer}}})
  await send('event',{type:'turn/end',seq:seq+1,data:{reason:{kind:'completed'}}})
  await reopen()
  assert.equal((await read()).lastRecall.questions[0].answerCoverage,outcome,answer)
 }
})
test('disconnected external Obsidian vault can be disabled without modifying v2 settings',async t=>{
 const {dataDir,panel,reopen}=instance(t)
 const vault=mkdtempSync(process.env.TMPDIR+'external-')
 const update=changes=>panel('updateSettings',{changes})
 await assert.rejects(update({obsidianAutoSync:true,obsidianVaultPath:dataDir+'/missing'}),/obsidianVaultPath/)
 await assert.rejects(update({obsidianAutoSync:true,obsidianVaultPath:dataDir}),/obsidianVaultPath/)
 await update({obsidianAutoSync:true,obsidianVaultPath:vault})
 rmSync(vault,{recursive:true})
 await update({obsidianAutoSync:false})
 await update({injectMaxTokens:1500})
 await reopen()
 const state=await panel('stats')
 assert.equal(state.injectMaxTokens,1500)
 assert.equal(state.obsidianAutoSync,false)
 assert.equal(state.obsidianVaultPath,vault)
})
