import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {Engine} from '../../bridge/process.js'
import {once} from 'node:events'
const spawn=t=>{const e=new Engine({dataDir:mkdtempSync(process.env.TMPDIR+'db-')});t.after(()=>e.close());return e}
test('first request and IPC version rejection',async t=>{
 const e=spawn(t)
 assert.equal((await e.request('hello'))?.protocol,3)
 await assert.rejects(e.request('bogus'),/unknown/)
 await assert.rejects(e.request('hello',{},AbortSignal.abort()))
 assert.equal((await e.request('hello')).protocol,3)
})
test('reap and restart without duplicate dispatch',async t=>{
 const e=spawn(t)
 assert.ok(await e.request('hello'))
 const pid=e.child.pid,dead=once(e.child,'exit');e.child.kill('SIGKILL');await dead
 assert.equal((await e.request('hello')).protocol,3)
 assert.notEqual(e.child.pid,pid)
 const last=e.child.pid;await e.close()
 assert.throws(()=>process.kill(last,0),{code:'ESRCH'})
 await assert.rejects(e.request('hello'),/closed/)
})
