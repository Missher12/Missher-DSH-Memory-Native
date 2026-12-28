import {Engine} from '../../bridge/process.js'
import {mkdtempSync,mkdirSync} from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
test('only the agreed revision can reach a child or a single turn',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'db-'),cwd=mkdtempSync(process.env.TMPDIR+'parent-')
 const session={id:'root',cwd},sub={id:'sub',cwd:cwd+'/child'},other={id:'other',cwd:cwd+'x'}
 mkdirSync(sub.cwd);mkdirSync(other.cwd)
 const e=new Engine({dataDir});t.after(()=>e.close())
 const panel=(method,input)=>e.request('panel',{method,input:{...input,sessionId:session.id},session})
 const ask=async who=>(await e.request('recall',{session:who,messages:[{role:'user',content:'整理一下布局。'}]})).block
 const text='请记住，所有价格字段统一使用人民币。'
 await e.request('event',{session,type:'user/message',data:{id:'uid',content:text}})
 await e.request('event',{session,type:'turn/end',data:{reason:{kind:'completed'}}})
 const job=await e.request('poll')
 const sourceId=job.prompt.match(/src_[a-f0-9]+/)[0]
 await e.request('settle',{id:job.id,text:JSON.stringify({complete:true,memories:[{content:text,kind:'decision',confidence:.99,quotes:[{sourceId,text}]}]})})
 const [{id,projectKey}]=(await panel('list',{})).items
 const ref={id,projectKey,scope:'project'}
 await panel('projectRules',{action:'once',...ref,revision:1})
 assert.match(await ask(session),/人民币/)
 await e.request('event',{session,type:'turn/end',data:{reason:{kind:'completed'}}})
 assert.equal(await ask(session),'')
 await panel('update',{...ref,patch:{pinned:true}})
 const grant={...ref,action:'set',mode:'children',revision:2}
 await assert.rejects(panel('projectRules',{...grant,revision:1}))
 await assert.rejects(panel('projectRules',{...grant,mode:'repository'}))
 await panel('projectRules',grant)
 assert.match(await ask(sub),/人民币/);assert.equal(await ask(other),'')
 assert.equal((await panel('projectBrief',ref)).rules.choices[id],'children')
 await panel('update',{...ref,patch:{pinned:false}})
 assert.equal(await ask(sub),'')
})
