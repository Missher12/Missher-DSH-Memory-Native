// Optional co-installation with 2.0.8. Resolve the host's own ESM instances,
// never another profile's classes or a global registry. A standalone bundle
// has no host/source-index.js and uses the native path unconditionally.
import {createHash} from 'node:crypto'
import {lstatSync,readFileSync,readdirSync,mkdtempSync,rmSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const host=fileURLToPath(new URL('../../host/',import.meta.url))
const published='7cd1b7b72054fe12f2838b03a9b0f3f9344987449f602f42008895dd2f614339'
const candidate='99b406353390ab7bf0048ef0d02cb4b0ca8a4515ebf1e885025f40b5860f98c5'
const yamlDigest='9ec94fd325cbf453b2352823c000c02184742c220e1efe9b0756931c605d28bc'
function compatible(){
 try{return verified()}catch{return false}
}
function verified(){
 if(!lstatSync(join(host,'source-index.js'),{throwIfNoEntry:false})?.isFile())return false
 if(!lstatSync(host).isDirectory())return false
 const signature=createHash('sha256')
 for(const file of readdirSync(host).filter(f=>f.endsWith('.js')).sort()){
  const path=join(host,file)
  if(!lstatSync(path).isFile())return false
  signature.update(file+'\0').update(createHash('sha256').update(readFileSync(path)).digest())
 }
 const build=signature.digest('hex')
 if(build!==published&&build!==candidate)return false
 // The public release eagerly imports its YAML parser. The candidate
 // loads it lazily. Validate that dependency before entering either host.
 const vendor=join(host,'../vendor'),yaml=join(vendor,'yaml'),parser=join(yaml,'parse.cjs')
 if(build===published||lstatSync(vendor,{throwIfNoEntry:false})){
  if(!lstatSync(vendor).isDirectory()||!lstatSync(yaml).isDirectory()||
     !lstatSync(parser).isFile()||createHash('sha256').update(readFileSync(parser)).digest('hex')!==yamlDigest)return false
 }
 const wasm=join(host,'lexical-rebuild.wasm')
 return lstatSync(wasm).isFile()&&
  createHash('sha256').update(readFileSync(wasm)).digest('hex')==='9253c8a9f13c602b4091aef8228ec0ee73e5e5038c803bcb1437e50f37de10ae'
}
let bindings
export function legacyIndexes(root,life){
 if(!root)return
 if(bindings===undefined){
  bindings=compatible()?Promise.all([import('../../host/source-index.js'),import('../../host/source-passages.js'),
   import('../../host/semantic-index.js'),import('../../host/store.js')]).catch(()=>null):null
 }
 if(!bindings)return
 return bindings.then(api=>{
  if(!api||life.aborted)return
  const [{SourceCandidateIndex},{SourcePassageIndex},{SemanticRecallIndex},{MemoryStore}]=api
  const sources=new SourcePassageIndex(root)
  life.addEventListener('abort',()=>sources.clear(),{once:true})
  return {
   covered(plan){
    // A fresh read-only view. Never call open(), which may upgrade old metadata.
    const store=new MemoryStore({root,rejectCorrupt:true})
    const index=new SourceCandidateIndex(store)
    try{
     return index.localCandidates([{query:plan.query,timeIntent:{kind:'current'}}],
      {projectKey:plan.key,now:Date.now()})!=null
    }catch{return false}
   },
   prepare:(key,signal)=>sources.prepare(key,signal).catch(()=>false),
   semantic:(args)=>lookup(SemanticRecallIndex,args),
  }
 })
}

// Keep the original search deadline and the original provider's cancellation
// semantics. Cache only vectors produced in this turn. Rust recomputes the
// authorized candidate set and scores full-length passages before delivery.
async function lookup(Index,{local,turn,plan,signal,waitMs}){
 const job=turn.embeddingJob
 const enabled=Boolean(job&&local?.embed&&!signal.aborted)
 const dir=enabled?mkdtempSync(join(tmpdir(),'memory-vector-')):null
 const cache=new Map()
 const provider={
  get state(){return local?.state},
  async embed(texts,mode,options){
   signal.throwIfAborted()
   const found=texts.map(t=>cache.get(mode+'\0'+t))
   const need=[...new Set(texts.filter((_,i)=>!found[i]))]
   if(need.length){
    const batch=await local.embed(need,mode,options?.signal?{signal:AbortSignal.any([options.signal,signal])}:{signal})
    if(batch.length!==need.length)throw Error('incomplete embedding batch')
    for(const [i,text] of need.entries())cache.set(mode+'\0'+text,batch[i])
   }
   return texts.map(t=>cache.get(mode+'\0'+t))
  }
 }
 const index=new Index(dir,{enabled,engine:provider})
 const rows=job?.passages.map((content,n)=>({id:job.id+'-'+n,scope:'project',projectKey:plan.key,
   kind:'source',status:'active',revision:1,content}))??[]
 try{
  await index.search(job?.queries??[plan.query],rows,{projectKey:plan.key,waitMs,signal,partial:true})
  return provider
 }finally{
  index.dispose()
  if(dir)void index.settle().catch(()=>{}).finally(()=>rmSync(dir,{recursive:true,force:true,maxRetries:2})).catch(()=>{})
 }
}
