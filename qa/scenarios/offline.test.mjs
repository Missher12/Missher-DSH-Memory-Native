import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readdirSync,readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import {Engine} from '../../bridge/process.js'
const invoke=promisify(execFile)
const root=process.env.TRIAL_ROOT??fileURLToPath(new URL('../../',import.meta.url))
const entry=join(root,'local-server.js')
const run=(...args)=>invoke(process.execPath,[entry,...args],{timeout:60000})
const fileHash=path=>createHash('sha256').update(readFileSync(path)).digest('hex')
test('offline downgrade requires an idle store, preserves the source, and publishes a verifiable pair',async t=>{
 const home=mkdtempSync(join(tmpdir(),'offline-'))
 const dir=join(home,'profiles','desktop'),source=join(home,'dsh-memory'),dest=join(home,'export')
 mkdirSync(dir,{recursive:true})
 mkdirSync(dest)
 const publish=()=>run('export-v2','--root',source,'--dest',dest)
 await assert.rejects(publish(),/existing Memory 3/)
 assert(!existsSync(source))
 const profile={name:'desktop',dir,home}
 const e=new Engine({},profile)
 t.after(()=>e.close())
 const session={id:'prior',cwd:home}
 const saved=await e.request('save',{session,id:'mem_keeps',event:'test',content:'本地工程的高程原点是 12 米。'})
 const owner=fileHash(join(source,'data-owner.json'))
 const config=JSON.parse((await run('print-config','--root',source,'--project',home)).stdout)
 assert(config.claudeMcpJson.mcpServers.dsh_memory.args.includes(source))
 await assert.rejects(publish(),/engine active/)
 assert.deepEqual(readdirSync(dest),[])
 assert.equal((await e.request('hello')).protocol,3)
 await e.close()
 const out=JSON.parse((await publish()).stdout)
 const manifest=JSON.parse(readFileSync(out.manifest))
 assert.equal(manifest.revisions,1)
 assert.equal(fileHash(join(out.snapshot,'.memory3/memory.sqlite')),manifest.sqlite)
 for(const [file,digest] of Object.entries(manifest.files)){
  assert.equal(fileHash(join(out.root,file)),digest)
 }
 const rows=readFileSync(join(out.root,'projects',saved.projectKey,'memories.jsonl'),'utf8')
 assert.equal(JSON.parse(rows.trim()).id,'mem_keeps')
 assert.equal(fileHash(join(source,'data-owner.json')),owner)
 await assert.rejects(publish(),/empty isolated/)
 const reopened=new Engine({},profile)
 t.after(()=>reopened.close())
 assert.equal((await reopened.request('panel',{method:'stats'})).total,1)
})
