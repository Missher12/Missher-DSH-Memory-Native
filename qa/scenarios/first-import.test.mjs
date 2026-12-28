import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {Engine} from '../../bridge/process.js'

test('a pending import lets active questions through and never applies a timed-out edit',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'first-library-'))
 const session={id:'first-import',cwd:join(tmpdir(),'gateway')}
 const global=join(dataDir,'global')
 mkdirSync(global)
 const now=Date.now()
 const rows=Array.from({length:18000},(_,i)=>{
   const content=i===0?'霁兰网关公网端口为 23678。':'独立的归档记录编号 '+i+'。'
   const contentHash=createHash('sha256').update(content).digest('hex')
   return JSON.stringify({id:'item'+i,scope:'global',kind:'fact',content,contentHash,
      revision:1,status:'active',tags:[],topic:null,sourceRefs:[],evidenceRole:'user',
      confidence:1,importance:.7,pinned:false,observedAt:now,updatedAt:now,createdAt:now})
 })
 writeFileSync(join(global,'memories.jsonl'),rows.join('\n')+'\n')
 const engine=new Engine({dataDir,capture:{enabled:false},semantic:{enabled:false}})
 t.after(()=>engine.close())
 const panel=(method,input={},ms=90000)=>engine.request('panel',{method,input},undefined,ms)
 const first=await panel('stats')
 assert(first.migrating&&first.total===rows.length)
 const setting=(value,ttl)=>panel('updateSettings',{changes:{injectMaxTokens:value}},ttl)
 const pending=setting(2140)
 const next=setting(2250)
 const expired=assert.rejects(setting(2360,5),/timeout|deadline/)
 const activity=panel('activity',{scope:'global',days:371})
 const status=await panel('semanticModel',{action:'status'})
 assert.equal(status.state,'disabled')
 assert.equal(status.migrating,true)
 const answer=await engine.request('recall',{session,messages:[{id:'one',role:'user',content:'霁兰网关对外端口是多少？'}]})
 assert.match(answer.block,/23678/)
 const [a,b,,early]=await Promise.all([pending,next,expired,activity])
 assert.equal(a.settings.injectMaxTokens,2140)
 assert.equal(b.settings.injectMaxTokens,2250)
 assert.equal((await panel('stats')).injectMaxTokens,2250)
 assert.equal(early.total,rows.length)
 assert.deepEqual(await panel('activity',{scope:'global',days:371}),early)
})
