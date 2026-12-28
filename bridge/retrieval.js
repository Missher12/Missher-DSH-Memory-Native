// Transport only. Rust decides which routes can run, performs the searches
// and rechecks each candidate after any asynchronous host operation.
export class SourceCandidateIndex {
 constructor(run){this.run=run}
 localCandidates(plan,signal){
  if(!plan.independent)return null
  return this.run(signal)
 }
}
export class SourcePassageIndex {
 constructor(key,run){this.key=key;this.run=run}
 prepare(key,signal){
  if(key!==this.key)return false
  return this.run(signal)
 }
}
export class SemanticRecallIndex {
 constructor(model){this.model=model}
 async search(queries,passages,{projectKey,waitMs,signal,remaining,run,input,host,plan}){
  signal.throwIfAborted()
  const turn=await passages.prepare(projectKey,signal)
  if(!turn){
   input.passagesUnavailable=true
   return run(signal)
  }
  if(!host&&(!turn.embeddingJob||!this.model?.embed||remaining()<=0))return turn
  const timeout=AbortSignal.timeout(Math.max(0,Math.min(waitMs??Infinity,remaining()-120)))
  const bound=AbortSignal.any([signal,timeout])
  // One deadline covers the legacy lookup and any remaining full-length
  // vectors. A stale or missing host index cannot become a source of truth.
  let model=this.model
  if(host){
   try{model=await host.semantic({local:model,turn,plan,signal:bound,waitMs})}
   catch{signal.throwIfAborted()}
  }
  if(!turn.embeddingJob)return turn
  const {id,queries:fields,passages:text}=turn.embeddingJob
  const vectors=async(texts,mode)=>{
   const rows=[]
   for(let n=0;n<texts.length;n+=16){
    bound.throwIfAborted()
    const matrix=await model.embed(texts.slice(n,n+16),mode)
    for(const row of matrix)rows.push(Array.from(row))
   }
   return rows
  }
  const compute=async()=>({id,queries:await vectors(fields,'query'),passages:await vectors(text,'passage')})
  input.embeddingResult=await Promise.race([
   new Promise(resolve=>bound.addEventListener('abort',()=>resolve(false),{once:true})),
   compute().catch(()=>false)
  ])
  return run(signal)
 }
}
export async function retrieve(engine,raw,input,local,signal,remaining,legacy){
 const run=s=>engine.request('recall',input,s,Math.max(1,remaining()))
 const preset=raw?.header?.agentPreset
 input.dot=preset==='dot'
 const plan=await engine.request('retrievalPlan',{session:input.session,messages:input.messages,preset,modelState:local?.state},signal,Math.max(1,remaining()))
 if(plan.direct)return run(signal)
 const host=legacy&&await legacy
 if(host){
  if(plan.independent&&host.covered(plan))return run(signal)
  const ready=await host.prepare(plan.key,signal)
  signal.throwIfAborted()
  if(!ready){
   input.passagesUnavailable=true
   input.embeddingResult=false
   return run(signal)
  }
 }else{
  const candidates=new SourceCandidateIndex(run)
  const result=await candidates.localCandidates(plan,signal)
  if(result)return result
 }
 const sources=new SourcePassageIndex(plan.key,run)
 const index=new SemanticRecallIndex(local)
 const output=await index.search([plan.query],sources,{projectKey:plan.key,waitMs:plan.short?160:undefined,signal,remaining,run,input,host,plan})
 if(!Array.isArray(output))return output
 // A host-supplied search can return an empty result without a Rust receipt.
 input.embeddingResult=false
 return run(signal)
}
