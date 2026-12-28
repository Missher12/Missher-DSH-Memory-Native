import test from 'node:test'
import {mkdtempSync,readFileSync,writeFileSync,symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {Engine} from '../../bridge/process.js'
import assert from 'node:assert/strict'
async function fixture(t){
 const dataDir=mkdtempSync(process.env.TMPDIR+'data-'),vaultPath=mkdtempSync(process.env.TMPDIR+'vault-')
 const e=new Engine({dataDir,obsidian:{vaultPath,folder:'日常记忆'}});t.after(()=>e.close())
 const session={id:'teach',cwd:'/tmp/books'}
 const panel=(method,input={})=>e.request('panel',{method,input,session})
 const {projectKey}=await e.request('save',{session,id:'mem_book',event:'teach',content:'山谷交接文件只用中文。'})
 const ref={projectKey,scope:'project',id:'mem_book'}
 return {panel,ref,vaultPath,e,session}
}
test('promote, edit, reject conflicting change, revoke note and graph',async t=>{
 const {panel,ref}=await fixture(t)
 await panel('knowledgePromote',ref)
 const {notes}=await panel('knowledgeList')
 assert.equal(notes.length,1)
 const {file}=notes[0],note=await panel('knowledgeNote',{file})
 assert.equal(note.memoryId,ref.id)
 const changes={file,title:'山谷交接',body:'新的说明',expectedMtimeMs:note.mtimeMs}
 assert.equal((await panel('knowledgeSave',changes)).saved,true)
 assert.equal((await panel('knowledgeSave',{...changes,body:'过期修改'})).reason,'conflict')
 assert.equal((await panel('knowledgeGraph',ref)).noteCount,1)
 await panel('removeMemory',ref)
 assert.equal((await panel('knowledgeList')).total,0)
 await assert.rejects(panel('knowledgeNote',{file}))
 await assert.rejects(panel('knowledgeNote',{file:'../settings.json'}))
})
test('Markdown export avoids overwriting manual changes and symlinks',async t=>{
 const {panel,ref,vaultPath}=await fixture(t)
 const out=await panel('obsidianExport')
 assert.equal(out.written,1)
 assert.equal((await panel('obsidianExport')).written,0)
 const path=join(vaultPath,'日常记忆','原始记录',ref.id+'.md')
 const changed=readFileSync(path,'utf8')+'\n编辑者附注\n';writeFileSync(path,changed)
 await panel('update',{...ref,expectedRevision:1,patch:{topic:'工作交接'}})
 const r=await panel('obsidianSync')
 assert.equal(r.conflicts.length,1)
 assert.equal(readFileSync(path,'utf8'),changed)
 const link=join(vaultPath,'link');symlinkSync(process.env.TMPDIR,link)
 await assert.rejects(panel('obsidianExport',{vaultPath:link}))
})
test('approval rejects stale revisions, undo and review are consistent',async t=>{
 const {panel,ref}=await fixture(t)
 const {record}=await panel('update',{...ref,patch:{status:'candidate'}})
 const req={...ref,action:'approve',members:[{id:ref.id,revision:record.revision}]}
 assert.equal((await panel('memoryReview')).candidates,1)
 const {token}=await panel('reviewDecision',req)
 assert.equal((await panel('memoryReview')).candidates,0)
 await assert.rejects(panel('reviewDecision',req))
 await panel('reviewDecision',{action:'undo',token})
 assert.equal((await panel('memoryReview')).candidates,1)
 await assert.rejects(panel('reviewDecision',{action:'undo',token}))
})
