import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {gzipSync} from 'node:zlib'
import {Engine} from '../../bridge/process.js'

const hash=s=>createHash('sha256').update(s).digest('hex')
function setup(t){
 const root=mkdtempSync(join(tmpdir(),'saved-record-'))
 const cwd=join(root,'orchid')
 mkdirSync(cwd)
 const open=name=>new Engine({dataDir:join(root,name),capture:{enabled:false},semantic:{enabled:false}})
 let worker=open('writer')
 t.after(()=>worker.close())
 const writer={cwd,id:'writer'}
 let seq=0
 const ask=(content,path=cwd,opts={})=>worker.request('recall',{
  host:true,session:{cwd:path,id:'reader-'+(++seq)},
  messages:[{role:'user',id:'q-'+seq,seq,content}],...opts})
 const save=(id,content)=>worker.request('save',{session:writer,id,event:id,content})
 const switchTo=async name=>{await worker.close();worker=open(name)}
 return {root,cwd,ask,save,switchTo}
}
test('a named saved record stays whole across punctuation, projects and a reopen',async t=>{
 const {root,save,switchTo,ask}=setup(t)
 const forms=['，','；','、','和','与','及','\n','  ']
 const data=[]
 for(const [n,sep] of forms.entries()){
  const content='青藤'+n+'版归档清单'+sep+'收货校对签名'+sep+'最后交给兰桥团队。'
  const {id,revision}=await save('memo_'+n,content)
  data.push({id,revision,content})
 }
 for(let pass=0;pass<2;pass++){
  if(pass)await switchTo('writer')
  for(const {content,id,revision} of data){
   const q=pass?'请核对这条记忆：「'+content+'」':'回忆一下此前确认的这条记录，'+content+'？'
   const r=await ask(q)
   assert.equal(r.report.questions.length,1)
   const hits=r.report.questions[0].injected
   assert.deepEqual(hits.map(h=>[h.id,h.revision,h.verified]),[[id,revision,true]])
   assert(r.block.includes(content.trim().replace(/\s+/g,' ')))
   assert.equal((await ask(q,join(root,'elsewhere'))).block,'')
   assert.equal((await ask('别查记忆。'+q)).block,'')
  }
 }
})
test('an exact saved summary can point to the authorized original, never verify its paraphrase',async t=>{
 const {root,ask,save,switchTo}=setup(t)
 const {projectKey}=await save('scope_probe','临时样本。')
 const base=join(root,'legacy')
 const src=join(base,'capture/sources')
 const dir=join(base,'projects',projectKey)
 const grants=join(base,'capture/recall-grants',projectKey)
 for(const p of [src,dir,grants])mkdirSync(p,{recursive:true})
 const excerpt='青藤工坊的交付清单按编号排序，复核人使用蓝色签章。'
 const text='内部编号 AB921 用在另一场排练。\n'+excerpt+'\n南屋设备的预约由仓库管理。'
 const summary='青藤工坊的交付清单按编号排序，复核人使用蓝色签章，另有五份副本。'
 const sessionId='writer',messageId='m1',at=Date.now()-10000
 const id='src_'+hash([sessionId,'user','message-id',messageId,text].join('\0')).slice(0,24)
 const ref={sessionId,messageId,sourceKind:'user',role:'user',at}
 const original={...ref,projectKey,id,compressed:true,textHash:hash(text),textBytes:Buffer.byteLength(text),identityKind:'message-id'}
 writeFileSync(join(src,id+'.json'),JSON.stringify(original))
 writeFileSync(join(src,id+'.json.gz'),gzipSync(text))
 writeFileSync(join(grants,id+'.json'),JSON.stringify({version:1,projectKey,sourceId:id,textHash:hash(text)}))
 const row={projectKey,scope:'project',id:'memo_test',kind:'decision',content:summary,contentHash:hash(summary),
  sourceRefs:[{...ref,sourceId:id}],evidenceRole:'user',quoted:false,revision:1,status:'active',
  observedAt:at,createdAt:at,updatedAt:at,confidence:1,importance:0.7,tags:[]}
 writeFileSync(join(dir,'memories.jsonl'),JSON.stringify(row)+'\n')
 const q='请回忆这条记忆：'+summary
 for(let pass=0;pass<2;pass++){
  await switchTo('legacy')
  const r=await ask(q)
  assert(r.block.includes(excerpt))
  assert.doesNotMatch(r.block,/五份副本|AB921|南屋/)
  assert.match(r.block,/待核实/)
  const hits=r.report.questions[0].injected
  assert.deepEqual(hits.map(h=>[h.id,h.revision,h.verified,h.sourceRefs[0].sourceId]),[[row.id,1,false,id]])
  assert.equal((await ask(q,join(root,'unrelated'))).block,'')
  assert.equal((await ask(q,undefined,{passagesUnavailable:true})).block,'')
 }
 writeFileSync(join(src,id+'.recall-blocked'),'1')
 assert.equal((await ask(q)).block,'')
 await switchTo('legacy')
 assert.equal((await ask(q)).block,'')
})
