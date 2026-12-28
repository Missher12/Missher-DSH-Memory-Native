import assert from 'node:assert/strict'
import {test} from 'node:test'
import {once} from 'node:events'
import {mkdtempSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Engine} from '../../bridge/process.js'
import {apply} from '../../index.js'

function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'engine-start-'))
 const engine=new Engine({dataDir:dir,capture:{enabled:false},semantic:{enabled:false}})
 t.after(()=>engine.close())
 return {engine,dir}
}
test('loading the executable alone cannot claim or write the profile',async t=>{
 const {engine,dir}=setup(t)
 engine.prime()
 const child=engine.child
 assert(child)
 for(let n=0;n<8;n++)engine.prime()
 assert.equal(engine.child,child)
 assert.equal(child.stdin.bytesWritten,0)
 assert.deepEqual(readdirSync(dir),[])
 const done=once(child,'close')
 await engine.close()
 await done
 assert.deepEqual(readdirSync(dir),[])
 assert.throws(()=>engine.prime(),/closed/)
})
test('activation overlaps process launch without opening storage on the registration stack',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'host-open-')),dispose=[]
 const ctx={get(){},logger:{info(){},warn(){}},on(){},effect:init=>{
  const end=init()
  if(typeof end==='function')dispose.unshift(end)
 }}
 t.after(async()=>{for(const d of dispose)await d()})
 const seen=[]
 const original=Engine.prototype.prime
 t.mock.method(Engine.prototype,'prime',function(){
  const reply=original.call(this)
  seen.push(this.child)
  return reply
 })
 apply(ctx,{dataDir,capture:{enabled:false},semantic:{enabled:false}})
 await Promise.resolve()
 assert.equal(seen.length,1)
 assert.equal(seen[0].stdin.bytesWritten,0)
 assert.deepEqual(readdirSync(dataDir),[])
})
for(const op of ['retrievalPlan','recall'])for(const cancel of [false,true]){
 test(op+' does not wait for a blocked handshake on '+(cancel?'cancellation':'timeout'),async t=>{
  const {engine}=setup(t),controller=new AbortController()
  const pending=engine.request(op,{session:{id:'caller'},messages:[]},controller.signal,cancel?30000:140)
  const child=engine.child
  // Hold the real reply without touching the user's machine, process or clock.
  child.stdout.pause()
  const count=child.stdin.bytesWritten
  if(cancel)controller.abort(new Error('cancelled by user'))
  let timer
  try{
   await Promise.race([assert.rejects(pending,cancel?/cancelled by user/:/cold start timeout/),
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('blocked the first prompt')),1200)})])
   assert.equal(child.stdin.bytesWritten,count)
  }finally{clearTimeout(timer);child.stdout.resume()}
  const result=await engine.request('hello')
  assert.equal(result.protocol,3)
  assert.equal(child,engine.child)
 })
}
test('exiting between launch and first use does not strand the next request',async t=>{
 const {engine,dir}=setup(t)
 engine.prime()
 const child=engine.child,done=once(child,'close')
 child.stdin.end()
 await done
 assert.deepEqual(readdirSync(dir),[])
 assert.equal((await engine.request('hello')).protocol,3)
 assert.notEqual(child,engine.child)
})

test('cold standalone lookup survives a stalled open without extending a model turn or an abort',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'cold-standalone-'))
 const cwd=join(dataDir,'project'),dispose=[],handlers={},warnings=[]
 const ctx={get(){},logger:{info(){},warn(s){warnings.push(s)}},
  on(k,fn){handlers[k]=fn;return()=>{}},
  effect(init){const end=init();if(typeof end==='function')dispose.unshift(end)}}
 const cfg={dataDir,capture:{enabled:false},maintenance:{enabled:false},semantic:{enabled:false}}
 const seed=new Engine(cfg)
 try{
  await seed.request('save',{session:{id:'a',cwd},event:'fact',id:'a',content:'霁兰网关的对外端口是 8456。'})
 }finally{await seed.close()}
 let child
 const original=Engine.prototype.prime
 t.mock.method(Engine.prototype,'prime',function(){
  const ret=original.call(this)
  if(!child){child=this.child;child.stdout.pause()}
  return ret
 })
 t.after(async()=>{child?.stdout.resume();for(const d of dispose)await d()})
 apply(ctx,cfg)
 await Promise.resolve()
 assert(child)
 const messages=[{id:'q',role:'user',content:'霁兰网关对外端口是多少？'}]
 const ask=(id,extra={})=>handlers['agent/pre-step']({agent:{session:{id,header:{cwd}}},messages,...extra},async()=>({kind:'enter',messages}))
 const hasHit=r=>r.messages.some(v=>v.source?.kind==='memory'&&JSON.stringify(v.content).includes('8456'))
 const abort=new AbortController()
 let returned=false
 const offline=ask('offline').finally(()=>{returned=true})
 const selected=ask('selected',{modelSelection:{provider:'offline-fixture',model:'fixture'}})
 const cancelled=ask('stopped',{signal:abort.signal})
 let timer
 try{
  await new Promise(resolve=>setImmediate(resolve))
  abort.abort(Error('local lookup cancelled'))
  const result=await Promise.race([Promise.all([cancelled,selected]),
   new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('interactive request stalled')),4500)})])
  assert(result.every(r=>!hasHit(r)))
  assert(warnings.some(line=>line.includes('cold start timeout')))
  assert(warnings.some(line=>line.includes('local lookup cancelled')))
  assert.equal(returned,false)
 }finally{clearTimeout(timer);child.stdout.resume()}
 assert(hasHit(await offline))
})
