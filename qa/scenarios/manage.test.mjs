import test from 'node:test'
import assert from 'node:assert/strict'
import {Engine} from '../../bridge/process.js'
import {mkdtempSync,existsSync} from 'node:fs'
function fixture(t){
 const dataDir=mkdtempSync(process.env.TMPDIR+'fresh-'),session={id:'cc',cwd:'/tmp/app'}
 const e=new Engine({dataDir});t.after(()=>e.close())
 const panel=(method,input={})=>e.request('panel',{method,input,session})
 const save=async id=>e.request('save',{session,id,content:'路演大厅工作证件要求 '+id,event:id})
 return {save,panel,e}
}
test('activity, bulk atomic rollback, topic changes and rebuild',async t=>{
 const {save,panel}=fixture(t)
 const {projectKey}=await save('doc1');await save('doc2')
 const ref={scope:'project',projectKey}
 const activity=await panel('activity',ref)
 assert.equal(activity.total,2);assert.equal(activity.days.length,1)
 assert.equal((await panel('bulkAction',{...ref,action:'delete',ids:['doc1','missing']})).rolledBack,true)
 assert.equal((await panel('list',ref)).total,2)
 await panel('update',{...ref,id:'doc1',patch:{topic:'灯光设计'}})
 await panel('update',{...ref,id:'doc2',patch:{topic:'灯光设计规范'}})
 assert.equal((await panel('topicSuggestions',ref)).suggestions.length,1)
 assert.equal((await panel('mergeTopics',{...ref,from:'灯光设计',to:'灯光设计规范'})).merged,1)
 assert.equal((await panel('rebuildIndex')).indexed,2)
 assert.equal((await panel('projectBrief',ref)).total,2)
})
test('export, preview and import never resurrect purged rows',async t=>{
 const a=fixture(t),b=fixture(t)
 const {projectKey}=await a.save('doc1')
 const payload=await a.panel('exportData')
 assert.equal(payload.schemaVersion,2)
 assert.equal((await b.panel('importData',{payload,dryRun:true})).imported,1)
 assert.equal((await b.panel('stats')).total,0)
 assert.equal((await b.panel('importData',{payload})).imported,1)
 const ref={id:'doc1',scope:'project',projectKey}
 await b.panel('removeMemory',ref);await b.panel('purgeMemory',ref)
 assert.equal((await b.panel('importData',{payload})).protectedDeleted,1)
 assert.equal((await b.panel('stats')).total,0)
})
test('backup keeps confirmed progress after restoring an older snapshot, never resurrects',async t=>{
 const {save,panel,e}=fixture(t)
 const {projectKey}=await save('old')
 const {path}=await panel('backup')
 assert(existsSync(path))
 const ref={scope:'project',projectKey,id:'old'}
 await panel('removeMemory',ref);await panel('purgeMemory',ref)
 await save('new')
 const dest=mkdtempSync(process.env.TMPDIR+'restored-')
 await e.request('restore',{path,dest})
 const other=new Engine({dataDir:dest});t.after(()=>other.close())
 const result=await other.request('panel',{method:'list',input:ref})
 assert.deepEqual(result.items.map(i=>i.id),['new'])
})
