// V8 snapshots are a host interchange format. On a first activation over a
// tiny, unrevised archive we can preserve synchronous compatibility without
// waiting for the SQLite process. Never replace a pre-existing checkpoint.
// All other archives follow the normal full Rust import.
import {readFileSync,readdirSync,lstatSync,linkSync,unlinkSync} from 'node:fs'
import {stageParts} from './persistence.js'
import {join} from 'node:path'
import {serialize} from 'node:v8'
import {randomUUID} from 'node:crypto'
import {crc32} from 'node:zlib'
import {tryLexicalRebuild} from './lexical-rebuild.js'
import {packCacheParts} from './cache-binary.js'
import {CACHE_FILE,packRecords,rememberAuthority} from './cache-records.js'

const stat=file=>lstatSync(file,{bigint:true,throwIfNoEntry:false})
function stamp(file){
 const v=stat(file)
 if(!v)return null
 if(!v.isFile()||v.size>65536n)throw Error('defer to native import')
 return [v.dev,v.ino,v.size,v.mtimeNs,v.ctimeNs].join(':')
}
function fingerprint(root){
 const blocked=['.memory3','.authority-intent.json','obsidian-purged-ids.json','recovery-revocations.json','data-owner.json',CACHE_FILE]
 if(blocked.some(f=>stat(join(root,f))))return
 const projectDir=join(root,'projects')
 const projects=stat(projectDir)
 if(projects&&(!projects.isDirectory()||readdirSync(projectDir).length))return
 const dir=join(root,'global')
 if(!stat(dir)?.isDirectory())return
 return stamp(join(dir,'memories.jsonl'))
}
export function checkpoint(root){
 const id=fingerprint(root)
 if(!id||!stat(join(root,'meta.json'))?.isFile())return
 const dir=join(root,'global'),file=join(dir,'memories.jsonl')
 const raw=new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file))
 if(!raw.endsWith('\n'))return
 const records=new Map()
 for(const line of raw.slice(0,-1).split('\n')){
  const r=JSON.parse(line)
  if(!r||typeof r.id!=='string'||!r.id||records.has(r.id)||r.revision!==1||r.status!=='active'||
     r.scope!=='global'||r.projectKey!=null||r.kind==='preference'||typeof r.kind!=='string'||
     typeof r.content!=='string'||r.sourceRefs?.length||r.captureTaskId||r.captureKey)return
  records.set(r.id,r)
  rememberAuthority(r,line)
 }
 const rows=[...records.values()]
 const index=tryLexicalRebuild(rows,r=>[r.content,r.tags?.join(' ')??'',r.topic??''].join(' '))
 if(!index)return
 const state={key:'global',scope:'global',projectKey:null,dir,file,records,lines:rows.length,bytes:Buffer.byteLength(raw),corrupt:0,stamp:id,intent:null}
 const graph={total:rows.length,records:rows.slice().sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,1000)}
 const packed=packRecords(new Map([['global',state]]),index,graph)
 // No preference rows are eligible for this synchronous path.
 const view={dated:[],undated:[],future:[],nextFutureAt:Infinity,best:new Int32Array([-1,-1]),size:1,preparedAt:Date.now(),total:0}
 const parts=packCacheParts({...packed,profile:{bytes:serialize(view),nextFutureAt:Infinity}})
 const header=Buffer.from(JSON.stringify({version:2,format:13,v8:process.versions.v8,
  stamp:[['global',id],['intent',null],['purged',null]],checksum:parts.reduce((crc,p)=>crc32(p,crc),0)}))
 const head=Buffer.alloc(Math.ceil((header.length+4)/8)*8)
 head.writeUInt32BE(header.length)
 header.copy(head,4)
 const stage=join(root,'.checkpoint-'+randomUUID())
 stageParts(stage,[head,...parts])
 try{
  if(fingerprint(root)===id)linkSync(stage,join(root,CACHE_FILE))
 }finally{unlinkSync(stage)}
}
