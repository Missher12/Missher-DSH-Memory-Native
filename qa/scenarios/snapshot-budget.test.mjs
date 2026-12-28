import test from 'node:test'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'

const base=process.env.TRIAL_ROOT?pathToFileURL(process.env.TRIAL_ROOT+'/'):new URL('../../',import.meta.url)
const {createPanelBackend}=await import(new URL('bridge/remote.js',base))

test('only a manual backup gets the extended integrity-check window', async ()=>{
 const life=new AbortController()
 const engine={
  async request(op,input,signal,timeout=30000) {
   assert.equal(op,'panel')
   assert.equal(signal,life.signal)
   return {method:input.method,timeout}
  },
 }
 const panel=createPanelBackend({lookup:async()=>null,engine,life,schedule(){},pump(){}})
 for(const name of ['stats','list','backup','update','activity','backup','stats']){
  const result=await panel[name]({timeout:10000000})
  assert.equal(result.method,name)
  assert.equal(result.timeout,name==='backup'?600000:30000)
 }
})

test('the host can inspect every method before attaching a lifetime', ()=>{
 const bare=createPanelBackend({})
 assert.equal(Object.keys(bare).length,38)
 for(const semantic of [undefined,{enabled:false},{enabled:true,modelDir:'/offline'}]){
  const panel=createPanelBackend({semantic})
  assert.deepEqual(Object.keys(panel).sort(),Object.keys(bare).sort())
  assert(Object.values(panel).every(fn=>typeof fn==='function'))
 }
})
