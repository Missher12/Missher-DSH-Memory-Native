import {Engine} from '../../bridge/process.js'
import {mkdtempSync} from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
test('settings, session policies, CAS, revision history, durable purge',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'db-'),session={id:'run',cwd:'/tmp/me'}
 let e=new Engine({dataDir});t.after(()=>e.close())
 const panel=(method,input={})=>e.request('panel',{method,input,session})
 const {projectKey}=await e.request('save',{id:'abc',content:'现场布置全文需要使用绿色。',session,event:'one'})
 const ref={id:'abc',projectKey,scope:'project'}
 await panel('updateSettings',{changes:{injectMaxTokens:3000,captureAutoRetry:true,captureEnabled:false}})
 await assert.rejects(panel('updateSettings',{captureEnabled:'0'}))
 await panel('sessionMemory',{sessionId:'run',write:false})
 await panel('update',{...ref,expectedRevision:1,patch:{content:'现场布置全文需要使用红色。'}})
 await assert.rejects(panel('update',{...ref,expectedRevision:1,patch:{content:'冲突内容不可见。'}}))
 await e.close();e=new Engine({dataDir})
 assert.equal((await panel('stats')).injectMaxTokens,3000)
 assert.equal((await panel('sessionMemory',{sessionId:'run'})).write,false)
 assert.equal((await panel('history',ref)).revisions.length,2)
 await panel('restoreRevision',{...ref,revision:1})
 assert.equal((await panel('list',ref)).items[0].content,'现场布置全文需要使用绿色。')
 await assert.rejects(panel('purgeMemory',ref))
 await panel('removeMemory',ref);await panel('restoreMemory',ref)
 await panel('removeMemory',ref);await panel('purgeMemory',ref)
 assert.equal((await panel('stats')).total,0)
 await assert.rejects(panel('history',ref))
})
