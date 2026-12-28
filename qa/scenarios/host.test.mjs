import test from 'node:test'
import {apply} from '../../index.js'
import {Readable} from 'node:stream'
import {mkdtempSync} from 'node:fs'
import assert from 'node:assert/strict'
test('rc4 rejects direct sessions property, panel uses trusted metadata',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'active-')
 let resolveRoute;const hooks={}
 const ready=new Promise(resolve=>resolveRoute=resolve)
 apply({get sessions(){throw Error('cannot get property sessions without inject')},get:k=>({webServer:{register:resolveRoute},sessionPersistence:{stat:id=>({id,header:{cwd:'/tmp/app'}})}})[k],on:(name,h)=>{hooks[name]=h},effect(f){const d=f();if(d)t.after(d)}},{dataDir})
 const route=await ready
 const req=Readable.from([Buffer.from(JSON.stringify({method:'sessionMemory',input:{sessionId:'s'}}))]);req.method='POST'
 let result
 await route.handler(req,{writeHead(){},end(b){result=JSON.parse(b)}})
 assert.equal(result.value.read,true)
 let calls=0
 await hooks['agent/pre-step']({agent:{id:'s'},messages:[]},()=>{calls++;return {kind:'enter',messages:[]}})
 assert.equal(calls,1)
})
