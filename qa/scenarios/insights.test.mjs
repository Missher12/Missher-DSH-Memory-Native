import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {Engine} from '../../bridge/process.js'
test('legacy usage, current turns and replay receipts yield real seven-day totals and timing',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'usage-')
 writeFileSync(dataDir+'/usage.jsonl',JSON.stringify({kind:'inject',items:2,tokens:101,at:Date.now()})+'\n')
 const session={id:'abc',cwd:'/tmp/total'}
 let e=new Engine({dataDir});t.after(()=>e.close())
 const panel=method=>e.request('panel',{method,session,input:{sessionId:session.id}})
 const event=(type,data)=>e.request('event',{type,session,data})
 const text='请记住，霁兰网关公网端口是 26801。'
 await event('user/message',{id:'m',content:text})
 await event('turn/end',{reason:{kind:'completed'}})
 const job=await e.request('poll'),sourceId=job.prompt.match(/src_[a-f0-9]+/)[0]
 const receipt={id:job.id,usage:{inputTokens:117,outputTokens:48,totalTokens:165},text:JSON.stringify({complete:true,memories:[{content:text,confidence:1,quotes:[{text,sourceId}]}]})}
 await e.request('settle',receipt);await e.request('settle',receipt)
 const r=await e.request('recall',{session,messages:[{role:'user',content:'霁兰网关公网端口是多少？'}]})
 assert.match(r.block,/26801/)
 await event('turn/end',{reason:{kind:'completed'}})
 await e.close();e=new Engine({dataDir})
 const stats=await panel('stats'),state=await panel('captureStatus')
 assert.equal(stats.usage.totals.injectTokens,101+r.report.contextUsage.tokens)
 assert.equal(stats.usage.totals.extractCalls,1)
 assert.equal(stats.usage.totals.extractProviderTotalTokens,165)
 assert.equal(stats.usage.totals.extractApplied,1)
 assert.equal(state.timings.total.count,1)
 assert.equal(state.storage.sources.count,1)
 assert.equal(state.budget.used,1)
})
