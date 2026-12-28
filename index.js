import {existsSync,lstatSync,mkdirSync,realpathSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {workload,createIdleMaintenance} from './bridge/idle.js'
import {retrieve} from './bridge/retrieval.js'
import {opening,capacity} from './bridge/context.js'
import {Engine} from './bridge/process.js'
import {wirePanel,createPanelBackend} from './bridge/remote.js'
import {PANEL_RESULT_TYPES} from './host/panel-methods.js'
import {randomUUID} from 'node:crypto'
import {dirname,isAbsolute,resolve,join} from 'node:path'
import {homedir} from 'node:os'
import {dispatch,reviewLocal,selection} from './bridge/host.js'
export const name='dsh-memory', inject=[]
import {forTurn,lookupSession,view} from './bridge/session.js'
export function apply(ctx,config={},options={}){
 if(config?.enabled===false)return
 const service=k=>{try{return ctx.get?.(k)}catch{return null}}
 const choice=source=>{try{return selection(source())}catch{return undefined}}
 const profile=service('profileContext')
 // Rust binds the directory to the DSH profile before it reads any memories.
 let transportRoot,directoryIdentity
 const identityOf=dir=>{
  const info=lstatSync(dir,{bigint:true})
  if(!info.isDirectory())throw Error('invalid memory directory')
  return String(info.dev)+':'+String(info.ino)
 }
 const explicit=typeof config.dataDir==='string'&&config.dataDir.trim()
 const native=profile?.name&&typeof profile.home==='string'&&isAbsolute(profile.home)&&
  typeof profile.dir==='string'&&isAbsolute(profile.dir)
 // An in-place upgrade can leave a complete older JS engine next to us.
 // A DSH profile always uses Rust, even in that directory. Only standalone
 // pre-profile callers need the synchronous V8 checkpoint and index bridge.
 const standalone=native?null:createRequire(import.meta.url)
 try{
  if(profile&&!native||!native&&!explicit)throw Error('profile-unavailable')
  const desktop=native&&profile.name==='desktop'&&resolve(profile.dir)===resolve(profile.home,'profiles/desktop')
  const root=explicit?resolve(explicit):join(desktop?profile.home:profile.dir,'dsh-memory')
  if(native&&!desktop&&root===join(profile.home,'dsh-memory'))throw Error('storage-owner-conflict')
  if(root===dirname(root))throw Error('storage-owner-invalid')
  for(let p=root;p!==dirname(p);p=dirname(p)){
   if(lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('storage-owner-invalid')
  }
  mkdirSync(root,{recursive:true,mode:0o700})
  transportRoot=realpathSync.native(root)
  directoryIdentity=identityOf(transportRoot)
  if(standalone)try{standalone('./bridge/v2/checkpoint.js').checkpoint(transportRoot)}catch{/* Optional, derived data only. */}
 }catch(error){
  const reason=['profile-unavailable','storage-owner-conflict'].includes(error?.message)?error.message:'storage-owner-invalid'
  const denied=Object.fromEntries(Object.keys(PANEL_RESULT_TYPES).map(k=>[k,async()=>{
   if(k!=='stats')throw Error(reason)
   return {health:{status:'unavailable',issues:[reason]}}
  }]))
  void wirePanel(ctx,denied).catch(()=>{})
  return
 }
 const resources=process.resourcesPath??resolve(dirname(process.execPath),'../Resources')
 const platform=process.platform==='win32'?'win':process.platform
 const runtimeFile=platform==='darwin'?'libonnxruntime.dylib':platform==='win'?'onnxruntime.dll':'libonnxruntime.so'
 const relative=join('node_modules','sherpa-onnx-'+platform+'-'+process.arch,runtimeFile)
 const candidates=[join(resources,'app.asar.unpacked/dsh',relative),join(resources,'dsh',relative)]
 const semantic={
  runtime:candidates.find(p=>existsSync(p))??candidates[0],
  modelDir:join(homedir(),'.cache/dsh-memory/models/multilingual-e5-small-761b726-v1'),
  warmLocal:Boolean(native),allowDownload:Boolean(native),
  ...config.semantic,
 }
 const engine=new Engine({...config,semantic,dataDir:explicit?transportRoot:undefined,directoryIdentity,claimDirectory:true},native?{name:profile.name,home:profile.home,dir:profile.dir}:undefined)
 const life=new AbortController()
 const legacy=standalone?.('./bridge/v2/indexes.js').legacyIndexes(transportRoot,life.signal)
 const warn=e=>{if(!life.signal.aborted)ctx.logger?.warn?.('[dsh-memory] '+e.message)}
 const lookup=id=>lookupSession(ctx,id)
 const submitted=new Map(),selectedBySession=new Map()
 const panel=createPanelBackend({lookup,engine,life,schedule,pump,semantic})
 void wirePanel(ctx,panel,life.signal).then(async info=>{
  if(life.signal.aborted)return
  const gateway=service('typertGateway')
  let selfTest=info.transport==='unavailable'?'failed':'pending'
  if(info.transport==='typert'&&typeof gateway?.invoke==='function'){
   const signal=AbortSignal.any([life.signal,AbortSignal.timeout(5000)])
   try {
    await gateway.invoke({namespace:'dshMemory',method:'stats',args:{input:{}},
     peer:{id:'dsh-memory-self-test',ctx,principal:{kind:'owner'},signal,interactions:'none',dispose:async()=>{}}})
    signal.throwIfAborted()
    selfTest='ready'
   }catch{selfTest='failed'}
  }
  if(life.signal.aborted||!transportRoot)return
  try{if(identityOf(transportRoot)!==directoryIdentity)return;writeFileSync(join(transportRoot,'panel-transport.json'),JSON.stringify({transport:info.transport,selfTest,at:Date.now()}),{flag:'wx',mode:0o600})}catch(e){if(e.code!=='EEXIST')warn(e)}
 }).catch(warn)
 if(config.inject?.enabled!==false&&options.semantic?.enabled===true)options.semantic.engine?.warmLocal?.()
 const snapshot=async()=>{
  try{
   const [agents,queue]=await Promise.all([service('agents')?.list?.(),service('typertGateway')?.getPendingRemoteEvents?.()])
   return workload(agents,queue)
  }catch{return 'unknown'}
 }
 let status='unknown',checking=false,nextDue=0,nextVault=0
 const runIdle=async(phase,live)=>{
  status=await snapshot()
  if(!live())return
  const response=await engine.request('maintenance',{phase,idleMs:housekeeping.quietMs()},life.signal,120000)
  if(phase==='heavy'&&response.state==='done')nextDue=performance.now()+3600000
 }
 const housekeeping=createIdleMaintenance({
   state:()=>status,enabled:()=>!life.signal.aborted,logger:ctx.logger,
   organize:live=>runIdle('light',live),maintain:live=>runIdle('heavy',live),
   heavyDue:()=>performance.now()>=nextDue
 })
 const idle=setInterval(async()=>{
  if(checking||life.signal.aborted)return
  checking=true
  try{
   status=await snapshot()
   await housekeeping.tick()
   if(!life.signal.aborted&&status==='idle'&&housekeeping.quietMs()>=60000&&performance.now()>=nextVault){
    nextVault=performance.now()+60000
    await engine.request('maintenance',{phase:'vault',idleMs:housekeeping.quietMs()},life.signal,120000)
   }
  }
  catch(e){warn(e)}finally{checking=false}
 },30000)
 idle.unref?.()
 let active=false,timer
 async function pump(){
  if(active||life.signal.aborted)return
  active=true
  try{
   while(!life.signal.aborted){
    const current=choice(()=>service('agentDefaultModel')?.currentSelection?.())
    const job=await engine.request('poll',{selection:current},life.signal)
    if(!job)break
    const pinned=selection(config.extraction)
    const allowed=pinned?[pinned]:[current,selectedBySession.get(job.sessionId)]
    const result=await dispatch(service('llm'),job,life.signal,allowed)
    await engine.request('settle',result,life.signal)
   }
  }catch(e){warn(e)}
  finally{active=false}
 }
 function schedule(enabled){
  if(enabled===false){clearInterval(timer);timer=null}
  if(enabled===true&&!timer&&!life.signal.aborted){timer=setInterval(pump,1500);timer.unref();void pump()}
 }
 // Overlap executable startup with host setup. Never send the profile to
 // the child during registration. Real work can still open it immediately.
 queueMicrotask(()=>{
  if(!life.signal.aborted)try{engine.prime()}catch(error){warn(error)}
 })
 // Defer directory access until registration and disposal callbacks have drained.
 const ready=new Promise(resolve=>setImmediate(()=>setImmediate(resolve))).then(async()=>{
  // A disposed activation must never start a second writer.
  if(life.signal.aborted)return
  const h=await engine.request('hello',{},life.signal)
  if(life.signal.aborted)return
  const dispose=service('systemPrompt')?.section?.({name:'dsh-memory:guidance',order:6200,text:h.guidance})
  if(typeof dispose==='function'){if(life.signal.aborted)dispose();else ctx.effect(()=>dispose,'dsh-memory.prompt')}
  schedule(h.capture)
 }).catch(warn)
 ctx.on('session/event',(session,event)=>{
  housekeeping.activity()
  if(event?.type==='agent/inbox/spliced'&&session?.id&&Number.isSafeInteger(event.time)){
   for(const m of event.data?.inserted??[]){
    if(m.role==='user'&&m.id&&m.source?.kind==='user'){
     const key=JSON.stringify([session.id,m.id])
     if(!submitted.has(key))submitted.set(key,event.time)
     if(submitted.size>2048)submitted.delete(submitted.keys().next().value)
    }
   }
   return
  }
  if(!['user/message','assistant/message','turn/end','turn/start'].includes(event?.type))return
  const {type,data,time,seq}=event
  const attached=view(session)
  const route=type==='user/message'?choice(()=>session.requestHeader?.()?.config):undefined
  if(attached&&type==='user/message'){
   selectedBySession.delete(attached.id)
   if(route)selectedBySession.set(attached.id,route)
   if(selectedBySession.size>2048)selectedBySession.delete(selectedBySession.keys().next().value)
  }
  void engine.request('event',{session:attached,type,data,time,seq,selection:route},life.signal).then(r=>{if(r?.wake)void pump()}).catch(warn)
 })
 ctx.on('agent/status',()=>{housekeeping.activity()}, {global:true})
 ctx.on('agent/pre-step',async(payload,next)=>{
  housekeeping.activity()
  const result=await next()
  if(result?.kind!=='enter'||!Array.isArray(result.messages))return result
  const messages=result.messages.filter(m=>m.source?.kind!=='memory'||m.source.plugin!==name)
  const clean=messages.length===result.messages.length?result:{...result,messages}
  try{
   const raw=payload.agent?.session
   const session=await forTurn(ctx,payload.agent)
   if(!session)return clean
   const signal=payload.signal?AbortSignal.any([life.signal,payload.signal]):life.signal
   let start=performance.now()
   const modelSelection=choice(()=>payload.modelSelection??raw?.requestHeader?.()?.config)
   const allowReview=typeof options.localSelector==='function'||!!modelSelection&&typeof service('llm')?.stream==='function'
   // A standalone reader has no model turn to unblock. A new executable
   // can still be opening when its first history query arrives. Await the
   // shared open just as other offline API methods do, honoring cancellation.
   // DSH and any model-backed call retain a single end-to-end deadline.
   if(standalone&&!modelSelection&&!allowReview&&!service('llm')){
    await engine.prepare(signal)
    start=performance.now()
   }
   const budget=await capacity(service,payload,messages,signal)
   const local=options.semantic?.enabled===true?options.semantic.engine:null
   const input={session,allowReview,localEmbeddings:typeof local?.embed==='function',modelSelection,opening:opening(raw,payload.step),capacity:budget,observedAt:Date.now(),host:true,observe:typeof options.recallObserver==='function',messages:messages.filter(m=>m.role==='user').map(({id,seq,role,source,content})=>({id,seq,role,source,content,submittedAt:id?submitted.get(JSON.stringify([session.id,id])):undefined}))}
   const remaining=()=>Math.max(0,1750-Math.ceil(performance.now()-start))
   let turn=await retrieve(engine,raw,input,local,signal,remaining,legacy)
   if(turn.historyJob && remaining()>0 && !signal.aborted){
    const {sessionId,id,seq}=turn.historyJob
    const bounded=AbortSignal.any([signal,AbortSignal.timeout(remaining())])
    input.previousUser=false
    try{
     const history=service('sessionQuery')
     if(history?.inspectSession&&id&&Number.isSafeInteger(seq)){
      const read=history.inspectSession(sessionId,old=>{
       if(old.id!==sessionId||old.header?.cwd!==session.cwd||seq<=(old.inheritedEventCount??0))return false
       const native=e=>e?.type==='user/message'&&e.data?.role==='user'&&e.data.source?.kind==='user'
       const current=old.eventAt(seq)
       if(!native(current)||current.seq!==seq||current.data.id!==id)return false
       for(let n=seq-1;n>=Math.max(old.inheritedEventCount??0,seq-4096);n--){
        bounded.throwIfAborted()
        const event=old.eventAt(n)
        if(!event||event.seq!==n||event.type==='agent/inbox/spliced')return false
        if(event.type==='user/message')return native(event)&&event.data.id?{sessionId,current:id,messageId:event.data.id,seq:n}:false
       }
       return false
      },bounded)
      input.previousUser=await Promise.race([read,new Promise(resolve=>bounded.addEventListener('abort',()=>resolve(false),{once:true}))])||false
     }
    }catch{}
    if(bounded.aborted||remaining()<=0)return clean
    turn=await engine.request('recall',input,signal,remaining())
   }
   if(turn.reviewJob&&remaining()>0&&!signal.aborted){
    const job=turn.reviewJob
    const bounded=AbortSignal.any([signal,AbortSignal.timeout(Math.max(0,Math.min(input.dot?360:Infinity,remaining()-170)))])
    const selected=await Promise.race([
     new Promise(resolve=>bounded.addEventListener('abort',()=>resolve(null),{once:true})),
     options.localSelector?reviewLocal(options.localSelector,job,bounded):dispatch(service('llm'),job,bounded,[modelSelection])
    ])
    if(!signal.aborted&&remaining()>0)turn=await engine.request('recall',{...input,review:selected??{id:job.id,timeout:true}},signal,remaining())
   }
   for(const event of turn.trace??[])options.recallObserver?.(event)
   if(!turn.block||life.signal.aborted||payload.signal?.aborted)return clean
   const context={id:randomUUID(),role:'user',content:[{type:'text',text:turn.block}],source:{kind:'memory',plugin:name}}
   // The user's question stays last when injecting a chronological
   // comparison. Never move system or assistant messages past each other.
   if(turn.report?.questions?.some(p=>p.eventOrder)){
    const i=messages.findLastIndex(m=>m.role==='user')
    if(i>=0)return {...result,messages:[...messages.slice(0,i),context,...messages.slice(i)]}
   }
   return {...result,messages:[...messages,context]}
  }catch(e){warn(e);return clean}
 })
 ctx.effect(()=>async()=>{life.abort();housekeeping.dispose();clearInterval(idle);clearInterval(timer);await engine.close();await ready},'dsh-memory.engine')
}
