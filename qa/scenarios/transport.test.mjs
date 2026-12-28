import test from 'node:test'
import assert from 'node:assert/strict'
import {dispatch} from '../../bridge/host.js'

const route = {provider:'local',model:'replay'}
const job = {id:'j1',...route,prompt:'synthetic',reasoningEffort:'medium'}
const delta = text => ({type:'text-delta', text})
const finish = kind => ({type:'finish',reason:{kind}})
test('only the selected provider and model may receive a request',async()=>{
 let calls=0
 const llm={stream(){calls++;return []}}
 for (const candidate of [undefined,{}, {provider:route.provider}, {model:route.model},
     {...route,provider:'other'}, {...route,model:'other'}]){
  const res=await dispatch(llm,job,undefined,[candidate])
  assert.deepEqual(res,{id:job.id,error:'NO_AUTHORIZATION',notSent:true})
 }
 assert.equal((await dispatch(llm,job,AbortSignal.abort(),[route])).notSent,true)
 assert.equal(calls,0)
})
test('long streams preserve split characters, first terminal state and bounded usage fields',async()=>{
 const payload='项目甲🪶 \\ 字符\n'.repeat(2111)
 for(const size of [1,17,218,4919,65536]){
  for(const kind of ['stop','max-tokens','length']){
   const llm={*stream(input){
    assert.equal(input.maxTokens,undefined)
    assert.equal(input.maxOutputTokens,undefined)
    assert.equal(input.reasoningEffort,job.reasoningEffort)
    for(let offset=0;offset<payload.length;offset+=size)yield delta(payload.slice(offset,offset+size))
    yield finish(kind)
    yield delta('late')
    yield finish('stop')
    yield {type:'usage',usage:{outputTokens:9013,inputTokens:82,foo:'omit',reasoningTokens:-1}}
   }}
   const res=await dispatch(llm,job,undefined,[route])
   assert.equal(res.text,payload)
   assert.equal(Boolean(res.truncated),kind!=='stop')
   assert.deepEqual(res.usage,{inputTokens:82,outputTokens:9013})
  }
 }
})
test('an idle or cancelled adapter cannot strand the queue, even if next never resolves',async()=>{
 for(const action of ['idle','abort']){
  const ctrl=new AbortController()
  let returns=0
  const llm={stream(){return {[Symbol.asyncIterator](){return this},next(){
   if(action==='abort')ctrl.abort()
   return new Promise(()=>{})
  },return(){returns++;return new Promise(()=>{})}}}}
  const res=await dispatch(llm,job,ctrl.signal,[route],15)
  assert.equal(res.error,'TRANSPORT')
  assert.equal(res.notSent,undefined)
  assert.equal(returns,1)
 }
})
test('an interrupted response cannot become an accepted receipt or leak provider detail',async()=>{
 for(const error of [{code:'UNKNOWN_MODEL'},{statusCode:404,code:'PI_AI_ERROR'}, {code:'private text'}]){
  const result=await dispatch({*stream(){yield delta('partial');throw Object.assign(Error('private text'),error)}},job,undefined,[route])
  assert.equal(result.error,error.code.includes(' ')?'TRANSPORT':error.code)
  assert.equal(result.status,error.statusCode)
  assert.equal(result.text,undefined)
  assert(!JSON.stringify(result).includes('private'))
 }
})
