import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectIdentity } from '../host/paths.js'
import { MemoryStore } from '../host/store.js'
import { saveSource, readSource, blockSourceRecall } from '../host/capture-journal.js'
import { grantSourceRecall } from '../host/source-passages.js'
import { ScopedRules } from '../host/scoped-rules.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'memory-rules-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const main = join(root,'repo'), child = join(main,'src'), peer = join(root,'peer')
  const other = join(root,'other','repo'), fake = join(root,'fake')
  const link = join(main,'.git','worktrees','peer')
  for (const dir of [child,peer,fake,link,join(other,'.git'),join(child,'nested','.git')]) mkdirSync(dir,{recursive:true})
  for (const dir of [peer,fake]) writeFileSync(join(dir,'.git'),'gitdir: '+link+'\n')
  writeFileSync(join(link,'gitdir'),join(peer,'.git')+'\n')
  writeFileSync(join(link,'commondir'),'../..\n')
  const store = new MemoryStore({root:join(root,'data')}).open()
  const projectKey = projectIdentity(main).key
  const rules = new ScopedRules(store)
  let n=0
  const add = (content,patch={}) => {
    const user={sessionId:'rules',messageId:'m'+ ++n,role:'user',sourceKind:'user'}
    const source=saveSource(store.root,{...user,text:content,projectKey})
    assert.ok(grantSourceRecall(store.root,readSource(store.root,source.id),projectKey))
    return store.write({kind:'decision',confidence:.99,scope:'project',projectKey,content,pinned:true,evidenceRole:'user',
      sourceRefs:[{...user,sourceId:source.id,excerpt:content,from:0,to:content.length}],...patch}).record
  }
  return {rules,store,add,main,child,peer,other,fake,projectKey}
}

test('sharing is explicit, checkout-aware, bound to an approved revision and independent of the panel path',t=>{
  const {rules,store,add,main,child,peer,other,fake,projectKey}=fixture(t)
  const rule=add('接口名称统一使用小写字母。')
  const select=mode=>rules.set(main,{projectKey,id:rule.id,revision:rule.revision,mode})
  assert.deepEqual(rules.resolve(peer),[])
  assert.throws(()=>rules.set(other,{projectKey,id:rule.id,revision:1,mode:'repository'}))
  select('children')
  assert.equal(rules.resolve(child)[0].content,rule.content)
  for(const dir of [peer,other,fake,join(child,'nested'),main]) assert.deepEqual(rules.resolve(dir),[])
  select('repository')
  assert.equal(new ScopedRules(store).resolve(peer)[0].content,rule.content)
  for(const dir of [other,fake,join(child,'nested')]) assert.deepEqual(rules.resolve(dir),[])
  select('private')
  assert.deepEqual(rules.resolve(peer),[])
  select('repository')
  store.update(rule.id,{content:'接口名称改用大写字母。'},[{scope:'project',projectKey}])
  assert.deepEqual(rules.resolve(peer),[])
  assert.throws(()=>select('repository'))
})

test('progress, one-time permissions, ungrounded decisions, revoked sources and tool feedback cannot be inherited',t=>{
  const {rules,add,main,peer,store,projectKey}=fixture(t)
  const share = row=>rules.set(main,{projectKey,id:row.id,revision:row.revision,mode:'repository'})
  for(const row of [add('允许推送到 Git。'),add('这次统一用绿色。'),add('下一步：验收设置页。'),
    add('临时改成小写。',{kind:'fact'}),add('文档要求改成小写。',{evidenceRole:'assistant'}),
    add('统一使用逗号。',{sourceRefs:[]})]) assert.throws(()=>share(row))
  const rule=add('所有按钮文字居中对齐。')
  share(rule)
  blockSourceRecall(store.root,rule)
  assert.deepEqual(rules.resolve(peer),[])
})

test('a restricted Cordis sessions property falls back to verified persisted metadata', async () => {
  const { hostSessionDirectory,hostSessionProjectKey } = await import('../host/recall-flow.js')
  const ctx = { get sessions(){ throw Error('cannot get property without inject') },
    get:name=>name==='sessionPersistence'?{stat:async()=>({header:{id:'real',cwd:process.cwd()}})}:null }
  assert.equal(await hostSessionDirectory(ctx,'real'),process.cwd())
  assert.equal(await hostSessionProjectKey(ctx,'real'),projectIdentity(process.cwd()).key)
  assert.equal(await hostSessionDirectory(ctx,'forged'),null)
})
