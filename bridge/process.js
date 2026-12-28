import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {readFileSync,lstatSync} from 'node:fs'
import {homedir} from 'node:os'

const base=fileURLToPath(new URL('../bin/memory-engine',import.meta.url))
const binary=base+(process.platform==='win32'?'.exe':'')
const maximum=64*1024*1024

export class Engine {
 #pending=new Map()
 #snapshots=new Set()
 #seq=0
 #closed=false
 #ready
 #release
 #opened=false
 #migrating=false
 #flushImport=false
 constructor(config,profile){this.config=config;this.profile=profile}
 // A fresh executable can spend most of its first turn in the OS loader.
 // Start it without an IPC frame. The child waits on stdin and cannot
 // resolve, claim or open any profile before the first actual request.
 prime(){
  if(this.#closed)throw Error('engine closed')
  if(this.child)return
  const info=lstatSync(binary)
  if(!info.isFile()||!lstatSync(base+'.sha256').isFile())throw Error('invalid engine binary')
  const expected=readFileSync(base+'.sha256','utf8').trim()
  const digest=createHash('sha256').update(readFileSync(binary)).digest('hex')
  if(expected!==digest)throw Error('binary mismatch')
  const env={HOME:homedir(),TZ:process.env.TZ,LANG:process.env.LANG}
  // On macOS most allocations belong to the one database thread. Keeping
  // a nano arena and per-core magazines after import can retain another
  // 18 MB. Limit only our child, without changing DSH or the model worker.
  if(process.platform==='darwin')Object.assign(env,{MallocNanoZone:'0',MallocMaxMagazines:'1'})
  if(process.platform==='win32')Object.assign(env,{SystemRoot:process.env.SystemRoot,USERPROFILE:homedir(),TEMP:process.env.TEMP,TMP:process.env.TMP})
  const child=spawn(binary,[],{windowsHide:true,stdio:['pipe','pipe','ignore'],env})
  this.child=child
  const stop=()=>{
   if(this.child!==child)return
   this.#opened=this.#migrating=this.#flushImport=false
   this.#snapshots.clear()
   this.child=this.#ready=this.#release=null
   for(const p of this.#pending.values())p.done(Error('memory engine offline'))
   child.kill()
  }
  this.#release=stop
  child.once('exit',stop);child.once('error',stop)
  child.stdin.on('error',stop);child.stdout.on('error',stop)
  let buf=Buffer.alloc(0)
  child.stdout.on('data',part=>{
   try{
    buf=buf.length?Buffer.concat([buf,part]):part
    while(buf.length>=4){
     const n=buf.readUInt32BE()
     if(n>maximum)throw Error('frame')
     if(buf.length<n+4)return
     const {id,v,error,value}=JSON.parse(buf.subarray(4,n+4));buf=buf.subarray(4+n)
     if(v!==3)throw Error('protocol')
     this.#snapshots.delete(id)
     this.#pending.get(id)?.done(error?Error(error):null,value)
    }
   }catch{stop()}
  })
 }
 #start(){
  if(this.#closed)throw Error('engine closed')
  if(this.#ready)return this.#ready
  this.prime()
  const stop=this.#release
  this.#ready=this.#send('open',{config:this.config,profile:this.profile},null,120000).then(res=>{
   if(this.#release!==stop||res?.protocol!==3)throw Error('protocol')
   this.#migrating=res.migrating===true
   this.#opened=true
   return res
  }).catch(error=>{stop();throw error})
  return this.#ready
 }
 #send(op,input,signal,timeout){
  signal?.throwIfAborted()
  const id=++this.#seq
  const body=Buffer.from(JSON.stringify({id,v:3,op,input,deadline:new Date().getTime()+Math.ceil(timeout)}))
  if(body.length>maximum)throw Error('oversize frame')
  const packet=Buffer.allocUnsafe(4+body.length);packet.writeUInt32BE(body.length);body.copy(packet,4)
  const child=this.child
  if(!child||child.stdin.writableLength+packet.length>maximum)throw Error('memory engine busy')
  return new Promise((resolve,reject)=>{
   const ending=this.#migrating&&op==='event'&&input?.type==='turn/end'
   if(ending)this.#flushImport=true
   if(op==='panel'&&input?.method==='backup'||op==='maintenance'&&input?.phase==='heavy')this.#snapshots.add(id)
   const done=(error,value)=>{
    if(!this.#pending.delete(id))return
    clearTimeout(timer);signal?.removeEventListener('abort',abort)
    if(ending&&!error&&value?.queued!==true)this.#migrating=this.#flushImport=false
    if(error)reject(error);else resolve(value)
   }
   const abort=()=>done(signal.reason)
   const timer=setTimeout(()=>done(Error('memory request timeout')),timeout)
   this.#pending.set(id,{done});signal?.addEventListener('abort',abort,{once:true})
   child.stdin.write(packet)
  })
 }
 async prepare(signal,timeout=30000){
  signal?.throwIfAborted()
  if(this.#opened&&!this.#closed)return
  const start=performance.now()
  const ready=this.#start()
  // One caller may stop waiting without aborting the shared handshake.
  let timer,abort
  const until=timeout-(performance.now()-start)
  try{
   await Promise.race([ready,new Promise((_,reject)=>{
    abort=()=>reject(signal.reason)
    if(signal?.aborted)return abort()
    signal?.addEventListener('abort',abort,{once:true})
    timer=setTimeout(()=>reject(Error('cold start timeout')),Math.max(0,until))
   })])
   signal?.throwIfAborted()
   if(performance.now()-start>=timeout)throw Error('cold start timeout')
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort)}
 }
 async request(op,input={},signal,timeout=30000){
  signal?.throwIfAborted()
  // Enqueue accepted session events before synchronous host teardown.
  // stdin.end() drains these frames even if the host does not await disposal.
  if(this.#opened&&!this.#closed)return this.#send(op,input,signal,timeout)
  // Historical event clocks belong to the question. Only elapsed process
  // time consumes the IPC timeout, including the initial handshake.
  const start=performance.now()
  if(op==='recall'||op==='retrievalPlan')await this.prepare(signal,timeout)
  else await this.#start()
  if(this.#closed)throw Error('engine closed')
  return this.#send(op,input,signal,Math.max(1,timeout-(performance.now()-start)))
 }
 async close(){
  this.#closed=true
  const c=this.child
  if(!c)return
  // EOF also interrupts snapshot verification and unwinds its private
  // staging directory. Allow the child to finish that work on slow disks.
  const timer=setTimeout(()=>c.kill('SIGKILL'),this.#flushImport||this.#snapshots.size?30000:2500)
  try{const ended=once(c,'close');c.stdin.end();await ended}finally{clearTimeout(timer)}
 }
}
