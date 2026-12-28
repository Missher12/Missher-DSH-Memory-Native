#!/usr/bin/env node
// Stdio transport only. Operations, visibility, provenance and scope are Rust-owned.
import {Engine} from './bridge/process.js'
import {createInterface} from 'node:readline'
import {resolve,dirname,basename,join} from 'node:path'
import {lstatSync,readFileSync,realpathSync} from 'node:fs'
import {createHash} from 'node:crypto'
const [cmd,...flags]=process.argv.slice(2)
const options=new Map()
for(let n=0;n<flags.length;n+=2){
 if(!flags[n].startsWith('--')||!flags[n+1])throw Error('invalid CLI options')
 options.set(flags[n].slice(2),flags[n+1])
}
const root=options.get('root')??process.env.DSH_MEMORY_ROOT
if(!root)throw Error('--root required')
const project=resolve(options.get('project')??process.cwd())
// Derive the DSH identity only from this explicit root or --profile-dir.
// A marker alone must never let one profile impersonate another.
function profileFor(dir){
 const file=join(dir,'data-owner.json')
 const info=lstatSync(file,{throwIfNoEntry:false})
 if(!info)return
 if(!info.isFile()||info.size>4096)throw Error('invalid owner marker')
 const owner=JSON.parse(readFileSync(file,'utf8'))
 if(owner.kind!=='profile')return
 const parent=dirname(dir)
 const profileDir=options.has('profile-dir')?resolve(options.get('profile-dir')):
   basename(dir)==='dsh-memory'?(basename(dirname(parent))==='profiles'?parent:join(parent,'profiles/desktop')):undefined
 if(!profileDir)throw Error('custom DSH root requires --profile-dir')
 const canonical=realpathSync.native(profileDir)
 if(createHash('sha256').update(canonical).digest('hex')!==owner.identity||
    options.has('profile')&&options.get('profile')!==owner.identity)throw Error('DSH profile mismatch')
 return {name:basename(canonical),dir:canonical,home:dirname(dirname(canonical))}
}
if(cmd==='export-v2'&&(!options.has('dest')||
 !lstatSync(join(resolve(root),'.memory3/memory.sqlite'),{throwIfNoEntry:false})?.isFile()))
 throw Error('export-v2 requires an existing Memory 3 root and --dest')
const e=new Engine({dataDir:resolve(root)},profileFor(resolve(root)))
const output=value=>{if(value!=null)process.stdout.write(JSON.stringify(value)+'\n')}
const send=payload=>e.request('local',{command:cmd,project,entry:import.meta.filename,node:process.execPath,payload})
try{
 if(cmd==='export-v2'){
  output(await e.request('rollback',{dest:resolve(options.get('dest'))},undefined,24*60*60*1000))
 }else if(cmd==='mcp'){
  for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
   let payload
   try{payload=JSON.parse(line);output(await send(payload))}
   catch{output({jsonrpc:'2.0',id:payload?.id??null,error:{code:payload?-32602:-32700,message:'invalid request'}})}
  }
 }else if(['codex-hook','claude-hook'].includes(cmd)){
  let bytes=0;const data=[]
  for await(const chunk of process.stdin){
   bytes+=chunk.length
   if(bytes>1024*1024)throw Error('hook input too large')
   data.push(chunk)
  }
  const payload=JSON.parse(Buffer.concat(data))
  output(await e.request('local',{command:cmd,payload,project:options.has('project')?project:payload.cwd}))
 }else if(cmd==='print-config')output(await send({}))
 else if(['start','status','stop','serve'].includes(cmd)){
  const action=cmd==='serve'?'start':cmd
  output(await e.request('panel',{method:'localSharing',input:{action}}))
  if(action==='start')await new Promise(done=>{
   const finish=()=>{clearInterval(check);done()}
   const check=setInterval(async()=>{
    try{if(!(await e.request('panel',{method:'localSharing',input:{action:'status'}})).running)finish()}catch{finish()}
   },1000)
   for(const event of ['SIGTERM','SIGINT'])process.once(event,finish)
  })
 }else throw Error('unknown command')
}finally{await e.close()}
