// Optional V2 directory codec. It stores no Markdown or parent identifiers.
// The Rust proof operation is always called on current bytes and a fresh
// authority lookup. A directory entry may only eliminate disk I/O.
import {createHash,randomUUID} from 'node:crypto'
import {lstatSync,readFileSync,writeFileSync,renameSync,unlinkSync,openSync,closeSync,fstatSync,constants,readdirSync} from 'node:fs'
import {join} from 'node:path'
const digest=text=>createHash('sha256').update(text).digest('hex')
const sig=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':')
const load=path=>{
 try{
  const st=lstatSync(path)
  if(!st.isFile()||st.size>16*1024*1024)return []
  const data=JSON.parse(readFileSync(path,'utf8'))
  if(![1,2].includes(data.version)||!Array.isArray(data.routes)||digest(JSON.stringify(data.routes))!==data.checksum)return []
  return data.routes.filter(r=>Array.isArray(r)&&/^[0-9a-f]{64}$/.test(r[0])&&typeof r[1]==='string')
 }catch{return []}
}
export class NoteDirectory{
 #entries=new Map()
 #hints
 #dir
 #path
 #call
 #pending
 #dirty=false
 #closed=false
 constructor(root,call,background){
  if(!lstatSync(root).isDirectory())throw Error('invalid data directory')
  this.#path=join(root,'derived-knowledge-directory.json')
  this.#dir=join(root,'knowledge')
  this.#hints=new Map(load(this.#path).map(([id,bucket,p])=>[id,[id,bucket,p??null]]))
  this.#call=call
  if(background)this.#pending=new Promise((resolve,reject)=>setImmediate(()=>{
   if(this.#closed)return resolve(false)
   try{this.refresh();resolve(true)}catch(e){reject(e)}
  }))
  else this.refresh()
 }
 waitUntilReady(signal){
  if(signal?.aborted||this.#closed)return Promise.resolve(false)
  const ready=this.#pending??Promise.resolve(true)
  if(!signal)return ready
  return new Promise((resolve,reject)=>{
    const abort=()=>resolve(false)
    signal.addEventListener('abort',abort,{once:true})
    ready.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort))
  })
 }
 dispose(){this.#closed=true;this.#entries.clear()}
 #read(row){
  const fd=openSync(join(this.#dir,row.file),constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
   const stat=fstatSync(fd)
   if(!stat.isFile()||sig(stat)!==row.signature)return
   const raw=readFileSync(fd,'utf8')
   if(sig(fstatSync(fd))!==row.signature)return
   const note=this.#call('knowledgeDocument',{action:'read',file:row.file,signature:row.signature,mtimeMs:stat.mtimeMs,raw})
   const route=[row.id,...this.#call('knowledgeProof',{action:'route',note})]
   if(JSON.stringify(route)!==JSON.stringify(row.route)){
    row.route=route;this.#dirty=true;this.#hints.set(row.id,route)
   }
   return note
  }catch(e){
   if(!/not a dsh knowledge note|invalid knowledge note name|ENOENT/.test(e.message))throw e
  }finally{closeSync(fd)}
 }
 #persist(){
  if(!this.#dirty||this.#closed)return
  const routes=Array.from(this.#entries.values(),r=>r.route).filter(Boolean)
  const raw=JSON.stringify({version:2,routes,checksum:digest(JSON.stringify(routes))})
  if(Buffer.byteLength(raw)>16*1024*1024)return
  const stage=this.#path+'.'+randomUUID()
  try{
   writeFileSync(stage,raw,{flag:'wx',mode:0o600})
   renameSync(stage,this.#path)
   this.#dirty=false
  }finally{try{unlinkSync(stage)}catch(e){if(e.code!=='ENOENT')throw e}}
 }
 refresh(){
  if(this.#closed)return
  const files=new Map()
  if(lstatSync(this.#dir,{throwIfNoEntry:false})?.isDirectory()){
   for(const file of readdirSync(this.#dir)){
    if(!file.endsWith('.md'))continue
    const st=lstatSync(join(this.#dir,file),{throwIfNoEntry:false})
    if(!st?.isFile())continue
    const signature=sig(st),id=digest(file+'\0'+signature)
    const row={id,file,signature,route:this.#hints.get(id)}
    if(!row.route)row.note=this.#read(row)
    if(row.route)files.set(file,row)
   }
  }
  if(this.#entries.size&&files.size<this.#entries.size)this.#dirty=true
  this.#entries=files
  this.#persist()
 }
 get(file){
  this.refresh()
  const row=this.#entries.get(file)
  return row&&this.#read(row)
 }
 *scan(projectKey,times,now){
  this.refresh()
  const routes=Array.from(this.#entries.values(),v=>v.route)
  const eligible=new Set(this.#call('knowledgeProof',{action:'prefilter',projectKey,times,now,routes}))
  try{
   for(const row of this.#entries.values()){
    if(!eligible.has(row.id))continue
    const note=row.note??this.#read(row)
    if(note)yield note
   }
  }finally{this.#persist()}
 }
}
