import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Engine} from '../../bridge/process.js'

const fact='青苇归档的保留期限是 713 天。'
const head='请记住这个项目的固定约定。'+fact
const note='这是团队长期使用的归档规则，后面我会在单独会话中查询。请按项目保存，适用于本工作目录。'
const background='说明中的其他文字只是本轮演练背景，不是要保存的规则。收到后回复确认即可。'
const route={provider:'local',model:'replay'}
async function capture(t,content){
 const session={id:'capture-consent',cwd:'/qa/consent'}
 const dataDir=mkdtempSync(join(tmpdir(),'scoped-'))
 const e=new Engine({dataDir,capture:{minTurnChars:100}})
 t.after(()=>e.close())
 await e.request('event',{type:'user/message',session,selection:route,data:{id:'msg1',content}})
 await e.request('event',{type:'turn/end',session,data:{reason:{kind:'completed'}}})
 return e.request('poll',{selection:route})
}
test('a positive instruction by itself enqueues the target',async t=>{
 assert((await capture(t,head+note))?.prompt.includes(fact))
})
test('a scoped instruction preserves the explicitly approved fact, without forwarding other background',async t=>{
 const job=await capture(t,head+note+background)
 assert(job,'no extraction for the explicitly approved fact')
 assert(job.prompt.includes(fact))
 assert(!job.prompt.includes('团队长期使用'))
 assert(!job.prompt.includes('演练背景'))
})
test('a denial or an ambiguous condition still suppresses extraction',async t=>{
 for(const text of [head+'不要保存本次对话。',head+'不需要保存这一条。',head+background+'请勿记录。',head+'这只是说明，不是要保存的规则。',head+'我的密码是样例。'+background]){
  assert.equal(await capture(t,text),null)
 }
})
