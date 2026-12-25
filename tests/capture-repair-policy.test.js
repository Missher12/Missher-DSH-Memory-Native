import test from 'node:test'
import assert from 'node:assert/strict'
import {repairDelay,repairPlan,repairRoute} from '../host/capture-repair.js'
import {resolveConfig} from '../host/config.js'

test('property: the delay grows to one hour and the attempt counter never makes a task terminal',()=>{
  const {capture}=resolveConfig({capture:{autoRetry:true}})
  const task={status:'unknown',callState:'unknown',segment:{entries:[{}]},failedAt:2000}
  let previous=0
  for(let i=0;i<=10000;i++){
    const wait=repairDelay(i)
    assert(wait>=15000&&wait<=3600000&&wait>=previous)
    assert.equal(repairPlan({...task,repairTries:i},capture).at,2000+wait)
    previous=wait
  }
  assert.equal(previous,3600000)
  for (const value of [false,0,1,'true',undefined,null]) assert.equal(repairPlan(task,resolveConfig({capture:{autoRetry:value}}).capture),null)
})
test('property: an interrupted write remains local for every combination of paid policy and previous retries',()=>{
  const task={status:'failed',callState:'completed',resultText:'saved',segment:{entries:[{}]},failedAt:100}
  for (let i=0;i<64;i++){
    const capture=resolveConfig({capture:{autoRetry:!!(i&1)}}).capture
    const row={...task,repairLeaf:!!(i&2),localRepair:!!(i&4),localWriteFailed:!!(i&8),manual:!!(i&16),singleRequest:!!(i&32)}
    assert.equal(repairPlan(row,capture).local,true)
    for(const patch of [{revokedOnRestore:true},{status:'skipped'},{status:'done'},{status:'running'},{continuationTaskIds:['a']}])
      assert.equal(repairPlan({...row,...patch},capture),null)
  }
})
test('pinned model has priority, stale credentials never trigger provider discovery',async()=>{
  const signal=new AbortController().signal
  const calls=[]
  const llm={resolveModelInfo:(provider,id)=>{calls.push([provider,id]);return {provider,id}}}
  const row={route:{provider:'one',model:'old'},resultFailureCode:'UNKNOWN_MODEL'}
  const pinned={provider:'one',model:'exact'}
  assert.deepEqual(await repairRoute(row,pinned,{provider:'one',model:'new'},llm,signal),pinned)
  assert.equal(await repairRoute(row,{provider:'two',model:'new'},null,llm,signal),undefined)
  assert.equal(await repairRoute(row,{},null,{resolveModelInfo:()=>({provider:'wrong',id:'old'})},signal),undefined)
  assert.deepEqual(calls,[['one','exact']])
})
