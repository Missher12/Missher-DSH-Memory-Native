import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,statSync,utimesSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {Engine} from '../../bridge/process.js'

test('external first-line evidence is visible before any catalog exists, then edited and revoked',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'first-line-')
 let worker=new Engine({dataDir})
 t.after(async()=>{await worker.close()})
 const session={id:'new-project',cwd:'/tmp/white-heron'}
 const {projectKey}=await worker.request('save',{session,id:'mem_unrelated',event:'init',content:'绘图默认用素色背景。'})
 const ask=async(id,cwd=session.cwd)=>(await worker.request('recall',{session:{id,cwd},host:true,messages:[{role:'user',seq:1,id,source:{kind:'user'},content:'白鹭项目的构建工具是什么版本？'}]})).block
 assert.doesNotMatch(await ask('before'),/Vite/)
 const dir=join(dataDir,'knowledge')
 mkdirSync(dir,{recursive:true})
 const path=join(dir,'build.md')
 const note=(key,v)=>['---','dsh_knowledge: true','scope: project','projectKey: '+key,'---','','白鹭项目的构建工具是 Vite '+v+'。',''].join('\n')
 writeFileSync(path,note(projectKey,'8.4.2'))
 const old=statSync(path)
 assert.match(await ask('live'),/Vite 8\.4\.2/)
 await worker.close()
 worker=new Engine({dataDir})
 assert.match(await ask('reopened'),/Vite 8\.4\.2/)
 for(const n of [3,5,9]){
  writeFileSync(path,note(projectKey,'8.4.'+n))
  utimesSync(path,old.atime,old.mtime)
  const block=await ask('changed-'+n)
  assert.ok(block.includes('Vite 8.4.'+n),block)
  assert.doesNotMatch(block,/8\.4\.2/)
  assert.doesNotMatch(await ask('other-'+n,'/tmp/other'),/Vite/)
 }
 unlinkSync(path)
 assert.doesNotMatch(await ask('removed'),/Vite/)
})
