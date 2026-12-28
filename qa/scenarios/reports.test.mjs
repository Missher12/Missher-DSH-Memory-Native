import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {Engine} from '../../bridge/process.js'
test('a persisted report stays session and revision bound, private queries never persist',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'reports-')
 const session={id:'r',cwd:'/tmp/reports'},ask='雨巷网关对外端口是多少？'
 let e=new Engine({dataDir})
 t.after(()=>e.close())
 const {projectKey}=await e.request('save',{session,event:'save',id:'mem_live',content:'雨巷网关公网端口是 7382。'})
 const reopen=async()=>{await e.close();e=new Engine({dataDir})}
 const read=(s=session)=>e.request('panel',{method:'stats',input:{sessionId:s.id,sessionOnly:true},session:s})
 const turn=async(content,seq)=>{
 const v=await e.request('recall',{messages:[{id:'u'+seq,role:'user',seq,content}],session})
 await e.request('event',{session,type:'turn/end',data:{reason:{kind:'completed'}}})
 return v
 }
 assert.match((await turn(ask,2)).block,/7382/)
 assert.equal((await turn('之前的配置？',1)).block,'')
 await reopen()
 assert.equal((await read()).lastRecall.turnKey,'id:u2')
 assert.equal((await read({...session,id:'other'})).lastRecall,null)
 const other=new Engine({dataDir})
 try{await other.request('panel',{method:'removeMemory',session,input:{id:'mem_live',scope:'project',projectKey}})}finally{await other.close()}
 assert.equal((await read()).lastRecall,null)
 await turn('不要保存这次记录。'+ask,3)
 await reopen()
 assert.equal((await read()).lastRecall,null)
})
