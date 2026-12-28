import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtempSync,renameSync,existsSync,mkdirSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
if(!process.env.HOME||process.env.MEMORY_TEST_DISPOSABLE!==process.env.HOME)throw Error('isolated storage only')
const {apply}=await import(join(process.env.TRIAL_ROOT,'index.js'))
for(const replace of [false,true])test('prewarm does not reopen a moved profile, replacement='+replace,async t=>{
 const tmp=mkdtempSync(join(process.env.TMPDIR,'fence-'))
 const dataDir=join(tmp,'explicit')
 const disposers=[]
 const ctx={get:()=>undefined,logger:{info(){},warn(){}},on(){},effect:f=>{const dispose=f();if(typeof dispose==='function')disposers.unshift(dispose)}}
 apply(ctx,{dataDir,capture:{enabled:false},maintenance:{enabled:false},semantic:{enabled:false}})
 t.after(async()=>{for(const dispose of disposers)await dispose()})
 assert(existsSync(dataDir))
 renameSync(dataDir,join(tmp,'moved'))
 if(replace)mkdirSync(dataDir)
 await new Promise(resolve=>setTimeout(resolve,750))
 if(replace)assert.deepEqual(readdirSync(dataDir),[])
 else assert.equal(existsSync(dataDir),false)
})
