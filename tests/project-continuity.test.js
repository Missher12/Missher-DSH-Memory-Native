import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveSource, readSource, blockSourceRecall } from '../host/capture-journal.js'
import { grantSourceRecall } from '../host/source-passages.js'
import { MemoryStore } from '../host/store.js'
import { ProjectContinuity, selectProjectHandoff } from '../host/project-continuity.js'

const key = 'project-a'
const scope = [{scope:'project',projectKey:key}]
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'memory-continuity-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=new MemoryStore({root}).open()
  const index=new ProjectContinuity(store)
  t.after(()=>index.dispose())
  let seq=0
  function add(topic,text,time,excerpts=[text],projectKey=key) {
    const at=Date.now()-1000000+time*10000
    const user={sessionId:'session-'+ ++seq,messageId:'user-'+seq,role:'user',sourceKind:'user',at}
    const source=saveSource(root,{...user,text,projectKey})
    assert.ok(grantSourceRecall(root,readSource(root,source.id),projectKey))
    return excerpts.map(excerpt=>{
      const from=text.indexOf(excerpt)
      const result=store.write({scope:'project',projectKey,topic,kind:'fact',confidence:.99,evidenceRole:'user',
        content:excerpt,sourceRefs:[{...user,sourceId:source.id,from,to:from+excerpt.length,excerpt}]})
      assert.ok(result.ok,JSON.stringify(result))
      return result.record
    })
  }
  return {store,index,add,root}
}

test('30 tasks retain current cross-session evidence after distraction, out-of-order capture, rebuilding and withdrawal',async t=>{
  const {store,index,add,root}=fixture(t)
  const all=[]
  for (let i=0;i<30;i++) {
    const topic='项目'+String(i+1).padStart(2,'0')
    const progress=topic+'停点：新快照已生成。'
    const lines=['下一步：复验'+topic+'。','待确认：'+topic+'排期。','已否决：'+topic+'旧方案。','验收结果：'+topic+'只验了界面。']
    const original=lines.join('')
    const old=()=>add(topic,topic+'停点：旧任务已停止。',1)
    if (i%2) old()
    const [row]=add(topic,progress,2)
    if (!(i%2)) old()
    add(topic,original,3,lines)
    if(i===0) await index.organize(()=>false)
    all.push({topic,progress,lines,row})
  }
  await index.organize(()=>true)
  const reopened=new ProjectContinuity(new MemoryStore({root}).open())
  t.after(()=>reopened.dispose())
  await reopened.organize(()=>true)
  assert.equal(index.summary(key,''),null)
  for (const {topic,progress,lines,row} of all) {
    const summary=index.summary(key,topic)
    assert.deepEqual(reopened.summary(key,topic),summary)
    assert.deepEqual(new Set(summary.map(item=>item.ref.excerpt)),new Set([progress,...lines]))
    assert.equal(summary[0].id,row.id)
    assert.equal(index.summary('unrelated-project',topic),null)
  }
  for (const [i,{topic,row}] of all.entries()) {
    if(i%2) store.remove(row.id,scope)
    else blockSourceRecall(root,row)
    assert.equal(index.summary(key,topic),null,topic+' stale progress')
  }
})

test('continuity refuses permission, ambiguous or corrected quotes and a stale pending field',t=>{
  const {index,store,add}=fixture(t)
  const [row]=add('备份','备份停点：已生成。',1)
  add('备份','下一步：允许发布到 Git。',2)
  const [check]=add('备份','待确认：验证日期。',3)
  assert.equal(index.summary(key,'备份').length,2)
  store.update(check.id,{content:'核对日期这一步已取消。'},scope)
  assert.deepEqual(index.summary(key,'备份').map(x=>x.id),[row.id])
  const small=selectProjectHandoff(store,null,{projectKey:key,subject:'备份',continuity:index,now:Date.now(),maxTokens:2})
  assert.equal(small,null)
  add('备份','下一步：核对文件。',4)
  add('备份','备份进度：复核结束。',5)
  assert.equal(index.summary(key,'备份').length,1)
})
