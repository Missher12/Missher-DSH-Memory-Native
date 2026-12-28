import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Engine} from '../../bridge/process.js'

test('long context keeps the whole question, original privacy rules and session isolation',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'long-history-'))
 const e=new Engine({dataDir,semantic:{enabled:false},capture:{enabled:false}})
 t.after(()=>e.close())
 const session={id:'author',cwd:join(dataDir,'project')}
 for(const [id,content] of [['public','霁兰网关公网端口为 23678。'],['internal','霁兰网关内网端口为 15930。'],['policy','珊瑚计划的归档保留期限为 739 天。']]){
  await e.request('save',{id,event:id,content,session})
 }
 const ask=async (content,other=false)=>{
  const result=await e.request('recall',{session:{id:'reader',cwd:other?join(dataDir,'elsewhere'):session.cwd},messages:[{role:'user',content}]})
  assert.equal((await e.request('panel',{method:'stats',input:{}})).total,3)
  return result.block
 }
 for(const n of [1024,8302,32768]){
  const final='霁兰网关对外端口是多少？'
  const background='后台按日期检查汇总表，前台显示交接对象和处理状态，仅为演示信息，不改变之前的项目约定。\n'.repeat(Math.ceil(n/22))
  for(const tag of ['\n现在只回答最后一个问题。','\n问题如下：\n','\n']){
   const prefix=background.slice(0,n-tag.length-final.length)+tag
   const query=prefix+final
   assert.equal(query.length,n)
   const block=await ask(query)
   assert.match(block,/23678/)
   assert.doesNotMatch(block,/15930|739/)
   assert.equal(await ask(query,true),'')
   const pair=await ask(query+'珊瑚计划的归档保留期限是多少天？')
   assert.match(pair,/23678/)
   assert.match(pair,/739/)
   assert.equal(await ask('别查记忆。'+query),'')
   assert.equal(await ask('示例 password: demo-token-for-test\n'+query),'')
  }
 }
})
