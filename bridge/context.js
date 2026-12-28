// Project only the host metadata needed by the native planner. No pricing,
// model invocation, conversation persistence or interpretation here.
const read = fn=>{try{return fn()}catch{return undefined}}
export function opening(session,step) {
 if(!Number.isSafeInteger(session?.seq)||session.seq<0||session.seq>64)return
 const events=read(()=>session.snapshotEvents(0,session.seq))
 if(!Array.isArray(events)||events.length>64)return
 return {step, inherited:session.inheritedEventCount, events:events.map(e=>({
   type:e?.type,kind:(e?.data?.source??e?.data?.message?.source)?.kind
 }))}
}
const project=m=>typeof m.content==='string'?m.content:JSON.stringify(m.content??[])
export async function capacity(service,payload,messages,signal){
 const session=payload.agent?.session
 const header=read(()=>session.requestHeader())
 const selection=payload.modelSelection??header?.config
 if(!selection?.provider||!selection?.model)return
 const matches=v=>v?.provider===selection.provider&&v?.model===selection.model
 const context=read(()=>session.requestContext())
 let window=matches(context)?context.contextWindow:null
 if(!Number.isSafeInteger(window)||window<1){
   const llm=service('llm')
   if(!llm?.resolveModelInfo)return
   const bounded=AbortSignal.any([signal,AbortSignal.timeout(750)])
   if(bounded.aborted)return
   try{
     const info=await Promise.race([
       new Promise(resolve=>bounded.addEventListener('abort',()=>resolve(null),{once:true})),
       llm.resolveModelInfo(selection.provider,selection.model,bounded)
     ])
     window=info?.context?.contextWindow
   }catch{return}
   if(!Number.isSafeInteger(window)||window<1)return
 }
 const meter=service('tokenMeter')
 const current=matches(header?.config)?header:{config:selection,tools:header?.tools}
 const usage=read(()=>meter.measure(session,current))
 return {window,occupied:usage?.totalTokens,output:payload.agent?.options?.maxTokens??current.config?.maxTokens,
   pending:messages.map(m=>({text:project(m),meter:read(()=>meter.estimateMessage(m))})),
   ...usage?.baseline?.kind==='usage'?{}:{
     visible:read(()=>session.deriveMessages().map(project)),tools:header?.tools?.length?JSON.stringify(header.tools):undefined
   }}
}
