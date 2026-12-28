import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'

const base=process.env.TRIAL_ROOT?pathToFileURL(process.env.TRIAL_ROOT+'/'):new URL('../../',import.meta.url)
const {Engine}=await import(new URL('bridge/process.js',base))
const {createPanelBackend}=await import(new URL('bridge/remote.js',base))

test('transfer status is visible across panel calls without polluting subsequent status reads', async t=>{
 const dataDir=realpathSync(mkdtempSync(join(tmpdir(),'model-test-')))
 const semantic={enabled:true,warmLocal:false,modelDir:join(dataDir,'cache'),allowDownload:true}
 const life=new AbortController()
 const engine=new Engine({dataDir,semantic})
 t.after(async()=>{life.abort();await engine.close()})
 const panel=createPanelBackend({lookup:async()=>undefined,engine,life,semantic})
 const model=(action,sourceDir)=>panel.semanticModel({action,sourceDir})
 const ready=Promise.withResolvers()
 t.mock.method(globalThis,'fetch',(_,opts)=>new Promise((resolve,reject)=>{
  opts.signal.addEventListener('abort',()=>reject(opts.signal.reason),{once:true})
  ready.resolve()
 }))
 const summary=()=>panel.stats({transfer:'ready'})
 const before=await summary()
 assert.notEqual(before.semantic.state,'ready')
 assert.equal((await model('prepare')).state,'preparing')
 await ready.promise
 const status=await model('status'),view=await summary()
 assert.equal(status.state,'downloading')
 assert.equal(view.semantic.state,status.state)
 assert.deepEqual(view.semantic.progress,status.progress)
 assert.equal(view.health.components.semantic.state,'running')
 assert(!('semantic' in await panel.stats({sessionOnly:true})))
 assert.equal((await model('import',dataDir)).state,'importing')
 for(let i=0;i<300&&(await model('status')).state!=='failed';i++)await delay(10)
 const failed=await summary()
 assert.equal(failed.semantic.state,'failed')
 assert.equal(failed.semantic.error,'model-preparation-failed')
 assert(failed.health.issues.includes('semantic-failed'))
 assert.equal(failed.health.components.semantic.action,'model')
 assert(!existsSync(join(semantic.modelDir,'download.lock')))
 assert.equal((await model('cancel')).state,'idle')
 assert.equal((await summary()).semantic.state,'idle')
 assert(!(await summary()).health.issues.includes('semantic-failed'))
})
