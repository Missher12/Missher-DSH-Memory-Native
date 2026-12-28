import test from 'node:test'
import assert from 'node:assert/strict'
import {Engine} from '../../bridge/process.js'
import {gzipSync} from 'node:zlib'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs'
const hash=t=>createHash('sha256').update(t).digest('hex')
test('v2 journal preserves interrupted and revoked rows, uses completed receipt only once',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'legacy-')
 const dir=dataDir+'/capture'
 mkdirSync(dir+'/sources',{recursive:true})
 const session={id:'r',cwd:'/tmp/legacy'}
 const projectKey='legacy-'+hash(session.cwd).slice(0,12)
 const writes=[]
 const make=(n,status,callState)=>{
  const id='cap_'+hash('task'+n).slice(0,24),sourceId='src_'+hash('source'+n).slice(0,24)
  const content='澜桥网关公网端口为 '+(24000+n)+'。',text='📒\n'+content
  const record={id:sourceId,sessionId:session.id,projectKey,role:'user',sourceKind:'user',compressed:true,textHash:hash(text),textBytes:Buffer.byteLength(text)}
  const path=dir+'/sources/'+sourceId+'.json'
  writeFileSync(path,JSON.stringify(record));writeFileSync(path+'.gz',gzipSync(text))
  const resultText=JSON.stringify({complete:true,memories:[{content,confidence:1,quotes:[{sourceId,text:content}]}]})
  writes.push(JSON.stringify({id,sessionId:session.id,projectKey,revision:1,sourceIds:[sourceId],status:'pending',attempts:0}))
  writes.push(JSON.stringify({id,sessionId:session.id,projectKey,revision:2,sourceIds:[sourceId],segment:{index:0,total:1,entries:[{sourceId,from:3,to:text.length}]},status,attempts:1,callState,resultText:callState==='completed'?resultText:undefined}))
  if(n===3)writeFileSync(dir+'/sources/'+sourceId+'.recall-blocked','1')
 }
 make(1,'running','completed');make(2,'running','requested');make(3,'running','completed')
 const raw=writes.join('\n')+'\n'
 writeFileSync(dir+'/capture-tasks.jsonl',raw)
 for(let pass=0;pass<2;pass++){
  const e=new Engine({dataDir,capture:{autoRetry:true}})
  try{
   for(let n=0;n<4;n++)assert.equal(await e.request('poll'),null)
   const stats=await e.request('panel',{method:'captureStatus'})
   assert.equal(stats.counts.total,3)
   assert.equal(stats.counts.unknown,1);assert.equal(stats.counts.done,1)
   const rows=(await e.request('panel',{session,method:'list',input:{projectKey}})).items
   assert.equal(rows.length,1);assert.match(rows[0].content,/24001/)
   assert.equal(readFileSync(dir+'/capture-tasks.jsonl','utf8'),raw)
  }finally{await e.close()}
 }
})
