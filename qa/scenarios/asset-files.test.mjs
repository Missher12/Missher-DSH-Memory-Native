import test from 'node:test'
import assert from 'node:assert/strict'
import {realpathSync,mkdtempSync, symlinkSync, linkSync, readFileSync, writeFileSync, existsSync, rmSync, unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'

const base=process.env.TRIAL_ROOT?pathToFileURL(process.env.TRIAL_ROOT+'/'):new URL('../../',import.meta.url)
const {ensureEmbeddingModel,promoteCompletePart}=await import(new URL('bridge/v2/embedding.js',base))
const sandbox=t=>{
 const dir=mkdtempSync(join(tmpdir(),'memory-asset-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 return dir
}
test('a resumable asset cannot append through a symbolic link or a hard link',async t=>{
 const dir=sandbox(t)
 let attempts=0
 t.mock.method(globalThis,'fetch',()=>{attempts++;throw Error('network forbidden')})
 const guard=join(dir,'preserved'), part=join(dir,'tokenizer.json.part')
 writeFileSync(guard,'preserve me')
 for(const link of (process.platform==='win32'?[linkSync]:[symlinkSync,linkSync])){
  link(guard,part)
  await assert.rejects(ensureEmbeddingModel(dir,{allowDownload:true}),/文件路径已变化/)
  assert.equal(readFileSync(guard,'utf8'),'preserve me')
  assert(!existsSync(join(dir,'download.lock')))
  unlinkSync(part)
 }
 assert.equal(attempts,0)
})
test('replace a model file only after validating all bytes of its pending replacement',async t=>{
 const dir=sandbox(t)
 const part=join(dir,'stage'),current=join(dir,'model')
 for(const len of [1,319,4102]){
  const next='a'.repeat(len)
  const digest=createHash('sha256').update(next).digest('hex')
  writeFileSync(current,'old')
  for(const invalid of ['b'.repeat(len), next.slice(1),next+'a']){
   writeFileSync(part,invalid)
   assert.equal(await promoteCompletePart(part,current,len,digest),false)
   assert.equal(readFileSync(current,'utf8'),'old')
  }
  writeFileSync(part,next)
  assert.equal(await promoteCompletePart(part,current,len,digest),true)
  assert.equal(readFileSync(current,'utf8'),next)
  assert(!existsSync(part))
 }
})

const {attachAssets}=await import(new URL('bridge/assets.js',base))
async function until(probe) {
 for(let n=0;n<500;n++){
  if(await probe())return
  await new Promise(resolve=>setTimeout(resolve,10))
 }
 assert.fail('transfer did not settle')
}

test('a pending profile check does not block cancellation or touch the model directory',async t=>{
 const root=realpathSync(sandbox(t)),modelDir=join(root,'model')
 const owner=new AbortController()
 const gate=Promise.withResolvers()
 const actions=[]
 const panel={async semanticModel({action}){
  actions.push(action)
  if(action==='status')await gate.promise
  return {state:'idle'}
 }}
 const current=attachAssets(panel,{modelDir,allowDownload:false},owner.signal)
 const run=(action,sourceDir)=>panel.semanticModel({action,sourceDir})
 await assert.rejects(run('import','relative'),/请选择模型目录/)
 try{
  const start=await run('import',root)
  assert.equal(start.state,'importing')
  assert.deepEqual(await run('import',root),start)
  assert.deepEqual(await run('prepare'),start)
  assert.deepEqual(await run('status'),start)
  assert.deepEqual(actions,['status'])
  assert.equal((await run('cancel')).state,'idle')
  assert.equal(current(),undefined)
 }finally{gate.resolve()}
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(actions,['status','cancel'])
 assert(!existsSync(modelDir))
})

test('cancellation and replacement serialize file ownership and never revive stale progress',async t=>{
 const root=realpathSync(sandbox(t)),modelDir=join(root,'model')
 const owner=new AbortController()
 let requests=0,aborts=0
 t.mock.method(globalThis,'fetch',(_,options)=>new Promise((resolve,reject)=>{
  requests++
  options.signal.addEventListener('abort',()=>{aborts++;reject(options.signal.reason)},{once:true})
 }))
 const panel={async semanticModel({action}){
  assert(['cancel','status'].includes(action))
  return {state:'idle'}
 }}
 const current=attachAssets(panel,{modelDir,allowDownload:true},owner.signal)
 const run=(action,sourceDir)=>panel.semanticModel({action,sourceDir})
 for(let seq=0;seq<10;seq++){
  assert.equal((await run('prepare')).state,'preparing')
  await until(()=>requests===seq+1)
  const transfer=await run('status')
  assert.equal(transfer.state,'downloading')
  assert.equal(transfer.progress.asset,'tokenizer.json')
  assert.deepEqual(await run('prepare'),transfer)
  if(seq%2===0)assert.equal((await run('cancel')).state,'idle')
  assert.equal((await run('import',root)).state,'importing')
  await until(()=>current()?.state==='failed')
  assert.equal((await run('status')).error,'model-preparation-failed')
  assert(!existsSync(join(modelDir,'download.lock')))
  assert.equal(aborts,seq+1)
 }
 assert.equal((await run('retry')).state,'preparing')
 await until(()=>requests===11)
 owner.abort()
 await until(()=>!current())
 assert.equal(aborts,11)
 assert(!existsSync(join(modelDir,'download.lock')))
})

test('an aborted verified file cannot replace an existing asset',async t=>{
 const root=sandbox(t)
 const pending=join(root,'part'),target=join(root,'unchanged')
 writeFileSync(pending,'valid')
 writeFileSync(target,'preserved')
 const digest=createHash('sha256').update('valid').digest('hex')
 await assert.rejects(promoteCompletePart(pending,target,5,digest,AbortSignal.abort()),e=>e.name==='AbortError')
 assert.equal(readFileSync(target,'utf8'),'preserved')
 assert.equal(readFileSync(pending,'utf8'),'valid')
})

test('an unrelated lock at the same path survives a canceled download',async t=>{
 const dir=realpathSync(sandbox(t))
 const lock=join(dir,'download.lock')
 const job=new AbortController()
 t.mock.method(globalThis,'fetch',()=>{
  unlinkSync(lock)
  writeFileSync(lock,'other owner')
  job.abort()
  throw job.signal.reason
 })
 await assert.rejects(ensureEmbeddingModel(dir,{allowDownload:true,signal:job.signal}),{name:'AbortError'})
 assert.equal(readFileSync(lock,'utf8'),'other owner')
})
