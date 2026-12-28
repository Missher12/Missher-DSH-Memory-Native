import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {Engine} from '../../bridge/process.js'
test('project isolation, port direction, revocation, correction, persistence',async t=>{
 const dataDir=mkdtempSync(process.env.TMPDIR+'db-')
 let e=new Engine({dataDir});t.after(()=>e.close())
 const session={id:'a',cwd:'/tmp/a/app'},other={id:'b',cwd:'/tmp/b/app'}
 const save=(id,content,s=session)=>e.request('save',{session:s,id,content,event:id})
 const search=async (text,s=session)=>e.request('recall',{session:s,messages:[{role:'user',content:text}]})
 for(const [id,content,s] of [['1','落雪网关公网端口为 23678。'],['2','落雪网关内网端口为 15930。'],['3','落雪网关公网端口为 49018。',other],['4','秋江网关公网端口为 20000。该端口已撤销。']])
  assert.equal((await save(id,content,s))?.revision,1)
 assert.equal((await save('1','落雪网关公网端口为 23678。')).revision,1)
 await assert.rejects(save('1','覆盖'))
 await e.close();e=new Engine({dataDir})
 const q='落雪网关对外端口是多少？'
 assert.deepEqual((await search(q)).verifiedValues,['23678'])
 assert.deepEqual((await search(q,other)).verifiedValues,['49018'])
 for(const item of ['秋江网关对外端口是多少？','把这两个 Markdown 文件排版调整一下。','陌生网关对外端口是多少？'])assert.equal((await search(item)).block,'')
 await save('5','珊瑚计划的归档保留期限为 739 天。')
 for(const sep of ['，','？','和','、','；']){
  const pieces=['落雪网关对外端口是多少','珊瑚计划的归档保留期限是多少天']
  for(const parts of [pieces,[...pieces].reverse()]){
   const r=await search(parts.join(sep)+'？')
   assert.match(r.block,/23678/);assert.match(r.block,/739/)
  }
 }
 const projectKey=(await search(q)).projectKey
 await e.request('panel',{method:'removeMemory',session,input:{id:'1',projectKey,scope:'project'}})
 await e.request('panel',{method:'purgeMemory',session,input:{id:'1',projectKey,scope:'project'}})
 assert.equal((await search(q)).block,'')
})
