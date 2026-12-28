import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,cpSync,readdirSync,readFileSync,writeFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Engine} from '../../bridge/process.js'

test('rejected restore permits a correct retry in the same untouched destination',async t=>{
 const home=realpathSync(mkdtempSync(join(tmpdir(),'restore-retry-')))
 const session={id:'initial',cwd:join(home,'project')}
 const profile=name=>({name,dir:join(home,'profiles',name),home})
 const open=(name,dataDir)=>{
  const engine=new Engine({dataDir,semantic:{enabled:false},capture:{enabled:false},maintenance:{enabled:false}},profile(name))
  t.after(()=>engine.close())
  return engine
 }
 const stats=engine=>engine.request('panel',{method:'stats',input:{},session})
 const create=async name=>{
  const root=join(profile(name).dir,'dsh-memory')
  mkdirSync(root,{recursive:true})
  const engine=open(name,root)
  const {projectKey}=await engine.request('save',{session,id:name,content:'项目代号是 '+name,event:'add-'+name})
  const {path}=await engine.request('panel',{method:'backup',input:{},session})
  return {engine,root,path,projectKey}
 }
 const a=await create('primary'),b=await create('secondary')
 const foreign=join(a.root,'.memory3','backups','foreign')
 cpSync(b.path,foreign,{recursive:true,errorOnExist:true,force:false})
 const restore=(path,dest)=>a.engine.request('restore',{path,dest})
 for(const name of ['empty','中文 目录']){
  const dest=join(home,name)
  mkdirSync(dest)
  for(let n=0;n<3;n++){
   await assert.rejects(restore(foreign,dest),/wrong owner/)
   assert.deepEqual(readdirSync(dest),[])
  }
  await restore(a.path,dest)
  assert.deepEqual(readdirSync(dest),['.memory3'])
  await assert.rejects(restore(a.path,dest),/empty isolated destination/)
  const restored=open('primary',dest)
  assert.equal((await stats(restored)).total,1)
  const records=await restored.request('panel',{method:'list',input:{scope:'project',projectKey:a.projectKey},session})
  assert.deepEqual(records.items.map(r=>r.id),['primary'])
 }
 const retained=join(home,'retained')
 mkdirSync(retained)
 const existing=join(retained,'keep.txt')
 writeFileSync(existing,'preserve',{flag:'wx'})
 for(const action of [()=>restore(a.path,retained),()=>a.engine.request('rollback',{dest:retained})]){
  await assert.rejects(action(),/empty isolated destination/)
  assert.deepEqual(readdirSync(retained),['keep.txt'])
  assert.equal(readFileSync(existing,'utf8'),'preserve')
 }
 assert.equal((await stats(a.engine)).total,1)
 assert.equal((await stats(b.engine)).total,1)
})
