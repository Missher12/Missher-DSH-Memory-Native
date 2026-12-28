import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {Engine} from '../../bridge/process.js'

const make = name => mkdtempSync(join(tmpdir(),name+'-'))
const session={id:'qa-报告',cwd:'/workspace/receipt'}
const sha=s=>createHash('sha256').update(s).digest('hex')

test('a migrated report survives rollback while edited or self-declared mirrors cannot replace a receipt', async t=>{
 const dataDir=make('receipt')
 writeFileSync(join(dataDir,'meta.json'),'{"schemaVersion":2}')
 const engine=new Engine({dataDir})
 t.after(()=>engine.close())
 await engine.request('save',{session,event:'first',id:'mem_report',content:'雨巷服务的管理端口是 7382。'})
 const recall=async(seq)=>{
  await engine.request('recall',{messages:[{id:'q'+seq,role:'user',seq,content:'雨巷服务的管理端口是多少？'}],session})
  await engine.request('event',{session,type:'turn/end',data:{reason:{kind:'completed'}}})
 }
 await recall(1)
 const rel=join('recall-reports',sha(session.id)+'.json')
 const original=readFileSync(join(dataDir,rel),'utf8')
 const exported=await engine.request('rollback',{dest:make('v2')})
 assert.equal(readFileSync(join(exported.root,rel),'utf8'),original)
 assert.equal(JSON.parse(original).memoryWriter,'native-v3')
 for(const update of ['\n',' ','\r\n']){
  const modified=original+update
  writeFileSync(join(dataDir,rel),modified)
  await recall(2+update.length)
  assert.equal(readFileSync(join(dataDir,rel),'utf8'),modified)
  const dest=make('foreign')
  await assert.rejects(engine.request('rollback',{dest}),/legacy changed/)
  assert.deepEqual(readdirSync(dest),[])
 }
})
test('an absolute host profile owns the directory across restarts and a conflicting profile is refused', async t=>{
 const home=make('profiles')
 const profile={name:'desktop',home,dir:join(home,'profiles','desktop')}
 mkdirSync(profile.dir,{recursive:true})
 const dataDir=join(home,'dsh-memory')
 for(let n=0;n<2;n++){
  const e=new Engine({},profile)
  try {
   const hello=await e.request('hello')
   const {health}=await e.request('panel',{method:'stats'})
   assert.equal(health.isolation,'profile')
   assert.equal(health.version,hello.build)
   assert.deepEqual(JSON.parse(readFileSync(join(dataDir,'data-owner.json'))),
    {kind:'profile',version:1,identity:sha(profile.dir)})
  }finally{await e.close()}
 }
 const bad=new Engine({dataDir},{...profile,dir:join(home,'profiles','web'),name:'web'})
 t.after(()=>bad.close())
 await assert.rejects(bad.request('hello'))
 assert.equal(JSON.parse(readFileSync(join(dataDir,'data-owner.json'))).identity,sha(profile.dir))
})
