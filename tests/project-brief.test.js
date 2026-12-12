import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveProjectBrief } from '../host/project-brief.js'
import { MemoryStore } from '../host/store.js'

const projectKey = 'brief-project', now = Date.UTC(2026, 10, 7)
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-brief-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new MemoryStore({ root, clock: () => now }).open()
  const write = (id, fields = {}) => {
    const result = store.write({ id, kind: 'fact', scope: 'project', projectKey,
      content: id + ' 对应原记录', confidence: .9, ...fields })
    assert.equal(result.ok, true)
    if (fields.status && !['active','candidate'].includes(fields.status)) {
      return store.update(id, {status:fields.status}, [{scope:result.record.scope,projectKey:result.record.projectKey}])
    }
    return result.record
  }
  return { store, write }
}
const items = brief => brief.sections.flatMap(s => s.items)

test('brief groups actual scoped records without inventing evidence or effective dates', t => {
  const {store,write}=fixture(t)
  const source={sessionId:'session-brief',messageId:'message-1',role:'user',sourceKind:'user',excerpt:'因为对账重叠，改到早晨。'}
  write('mem_brief_fact',{observedAt:now-1000,validFrom:null})
  write('mem_brief_decision',{kind:'decision',content:'改到早晨，因为对账重叠。',sourceRefs:[source]})
  write('mem_brief_old',{status:'superseded',validFrom:now-10000,validTo:now-5000})
  write('mem_brief_candidate',{status:'candidate'})
  write('mem_brief_future',{validFrom:now+10000})
  write('mem_brief_deleted',{status:'deleted'})
  write('mem_brief_other',{projectKey:'another-project'})
  write('mem_brief_global',{scope:'global',projectKey:null})
  const brief=deriveProjectBrief(store,{projectKey,now})
  assert.equal(brief.total,5)
  assert.deepEqual(brief.sections.map(s=>s.id),['current','decisions','history','unresolved'])
  const decision=items(brief).find(r=>r.id==='mem_brief_decision')
  assert.equal(decision.content,'改到早晨，因为对账重叠。')
  assert.deepEqual(decision.sourceRefs,[source])
  assert.equal(items(brief).find(r=>r.id==='mem_brief_fact').validFrom,null)
  assert.deepEqual(new Set(brief.sections.find(s=>s.id==='unresolved').items.map(r=>r.id)),new Set(['mem_brief_candidate','mem_brief_future']))
  assert.ok(items(brief).every(r=>r.scope==='project'&&r.projectKey===projectKey))
})

test('brief reflects changed, superseded and forgotten authority immediately', t => {
  const {store,write}=fixture(t),scopes=[{scope:'project',projectKey}]
  write('mem_brief_live',{content:'保留 19 天。'})
  assert.equal(items(deriveProjectBrief(store,{projectKey,now}))[0].content,'保留 19 天。')
  store.update('mem_brief_live',{content:'保留 27 天。'},scopes)
  const changed=items(deriveProjectBrief(store,{projectKey,now}))[0]
  assert.equal(changed.content,'保留 27 天。');assert.equal(changed.revision,2)
  store.update('mem_brief_live',{status:'superseded',validTo:now},scopes)
  assert.equal(deriveProjectBrief(store,{projectKey,now}).sections[0].id,'history')
  store.remove('mem_brief_live',scopes)
  assert.equal(deriveProjectBrief(store,{projectKey,now}).total,0)
})

test('brief pages once across all sections and does not read off-page text', () => {
  let reads=0
  const records=Array.from({length:530},(_,i)=>({
    id:`mem_page_${i}`,revision:1,scope:'project',projectKey,kind:i<240?'fact':'decision',status:i<480?'active':'candidate',
    validFrom:null,validTo:null,observedAt:null,
    get content(){reads++;return `record ${i}`},sourceRefs:[],
  }))
  const store={list:()=>records},all=[]
  let offset=0
  do {
    const page=deriveProjectBrief(store,{projectKey,limit:200,offset,now})
    assert.equal(page.total,530)
    all.push(...items(page).map(r=>r.id));offset=page.nextOffset
  } while(offset!==null)
  assert.equal(all.length,530);assert.equal(new Set(all).size,530)
  assert.equal(reads,530,'Only one page of bodies should be read per call')
  assert.equal(items(deriveProjectBrief(store,{projectKey,offset:600,now})).length,0)
})

test('brief rejects missing scope and invalid pagination',()=>{
  const store={list:()=>{throw Error('must not read store')}}
  for(const input of [{},{projectKey:'../outside'},{projectKey,limit:201},{projectKey,limit:0},{projectKey,offset:-1},{projectKey,offset:.5}]) {
    assert.throws(()=>deriveProjectBrief(store,input),TypeError)
  }
})

test('idle topics bring scoped, authorized snapshot conditions together and recheck revocations on read', async t => {
  const { saveSource, readSource, writeTurnIntake, turnIdOf } = await import('../host/capture-journal.js')
  const { grantSourceRecall } = await import('../host/source-passages.js')
  const { ProjectTopics } = await import('../host/project-topics.js')
  const { createPanelBackend } = await import('../host/remote.js')
  const { store, write } = fixture(t)
  const { root } = store, scopes = [{ scope: 'project', projectKey }]
  const topics = new ProjectTopics(store)
  t.after(() => topics.dispose())
  let seq = 0
  const add = (text, fields = {}, { grant = true, reuse } = {}) => {
    seq++
    const key = fields.projectKey ?? projectKey
    const source = reuse ?? saveSource(root, { projectKey: key, sessionId: 'snap-' + seq, messageId: 'm-' + seq,
      role: 'user', sourceKind: 'user', text })
    if (grant) assert.ok(grantSourceRecall(root, readSource(root, source.id), key))
    const record = write('mem_snap_' + seq, { content: text + '（记录' + seq + '）', topic: '潮汐快照',
      evidenceRole: 'user', sourceRefs: [{ ...source, sourceId: source.id, from: 0, to: text.length, excerpt: text }],
      ...fields })
    return { record, source }
  }
  const current = add('潮汐快照每天 03:25 执行。')
  add('潮汐快照每天 03:25 执行。')
  const reason = add('之所以调整，是为了错开月末校验。')
  add('潮汐快照保留 18 天。')
  add('潮汐快照保留 23 天。')
  add('潮汐快照每天 01:15 执行。', { validTo: now - 5 })
  const candidate = add('潮汐快照改用青色标记。', { status: 'candidate' })
  add('别的项目采用紫色快照。', { projectKey: 'another-project' })
  add('同一项目的其他维护决定。', { topic: '其他主题' })
  add('未经原文授权的推测。', {}, { grant: false })
  const denied = add('旧提炼来源随后被要求禁存。')
  const original = readSource(root, denied.source.id)
  writeTurnIntake(root, { id: turnIdOf({ sessionId: original.sessionId, sourceIds: [original.id] }),
    projectKey, sessionId: original.sessionId, sourceIds: [original.id], status: 'skipped', noSave: true })
  const api = createPanelBackend({ root, store, projectTopics: topics })
  const browse = () => api.projectBrief({ projectKey, relatedTo: current.record.id })
  assert.equal(browse().total, 0)
  await topics.organize(() => true)
  const result = browse(), rows = items(result)
  assert.equal(result.total, 6)
  const time = rows.find(row => row.content === '潮汐快照每天 03:25 执行。')
  assert.equal(time.sourceRefs.length, 2)
  assert.equal(time.members.length, 2)
  assert.deepEqual(result.sections.find(section => section.id === 'history').items.map(row => row.content), ['潮汐快照每天 01:15 执行。'])
  assert.deepEqual(new Set(rows.filter(row => row.conflict).map(row => row.content)), new Set(['潮汐快照保留 18 天。', '潮汐快照保留 23 天。']))
  assert.ok(rows.some(row => row.content.includes('月末校验')))
  assert.doesNotMatch(JSON.stringify(result), /未经原文授权|紫色快照|其他维护决定|要求禁存/)
  assert.equal(api.projectBrief({ projectKey: 'another-project', relatedTo: current.record.id }).total, 0)
  assert.ok(items(api.projectBrief({ projectKey })).some(row => row.id === current.record.id && row.relatedTopic === '潮汐快照'))
  assert.equal(store.history(current.record.id, scopes).length, 1)
  const writer = new MemoryStore({ root }).open()
  const homeRow = id => items(api.projectBrief({ projectKey })).find(row => row.id === id)
  write('mem_unrelated_write', { topic: '无关的编辑', content: '这是日常编辑的另一条项目记忆。' })
  assert.equal(homeRow(current.record.id).relatedTopic, '潮汐快照')
  assert.ok(items(browse()).some(row => row.content.includes('月末校验')))
  // Revoke the independent grant while the candidate and all its fields remain in authority.
  const { blockSourceRecall } = await import('../host/capture-journal.js')
  blockSourceRecall(root, candidate.record)
  assert.equal(homeRow(candidate.record.id).content, candidate.record.content)
  assert.deepEqual(homeRow(candidate.record.id).sourceRefs, [])
  assert.equal(homeRow(candidate.record.id).relatedTopic, undefined)
  assert.doesNotMatch(JSON.stringify(browse()), /青色标记/)
  writer.update(reason.record.id, { content: '审阅后更新的项目正文。' }, scopes)
  const changed = homeRow(reason.record.id)
  assert.equal(changed.content, '审阅后更新的项目正文。')
  assert.equal(changed.revision, 2)
  assert.deepEqual(changed.sourceRefs, [])
  assert.equal(changed.relatedTopic, undefined)
  assert.doesNotMatch(JSON.stringify(browse()), /月末校验/)
  writer.update(current.record.id, { topic: '其他计划' }, scopes)
  assert.equal(homeRow(current.record.id).relatedTopic, undefined)
  assert.equal(browse().total, 0)
  writer.remove(current.record.id, scopes)
  assert.equal(homeRow(current.record.id), undefined)
  assert.equal(browse().total, 0)
})

test('the archive recovers an exact authorized original from a legacy message reference', async t => {
  const { saveSource, readSource, blockSourceRecall } = await import('../host/capture-journal.js')
  const { grantSourceRecall } = await import('../host/source-passages.js')
  const { store, write } = fixture(t)
  const text = '晚班核对时保留七天的恢复副本。'
  const message = { sessionId: 'old-project-session', messageId: 'confirmed-line', role: 'user', sourceKind: 'user' }
  const saved = saveSource(store.root, { ...message, text, projectKey, at: now - 1 })
  assert.ok(grantSourceRecall(store.root, readSource(store.root, saved.id), projectKey))
  const record = write('mem_legacy_archive', { content: text, evidenceRole: 'user', sourceRefs: [message] })
  const other = write('mem_legacy_other', { content: text, evidenceRole: 'user', sourceRefs: [message], projectKey: 'another-project' })
  const read = (key, id) => items(deriveProjectBrief(store, { projectKey: key, now })).find(item => item.id === id)
  const [quote] = read(projectKey, record.id).sourceRefs
  assert.equal(quote.sourceId, saved.id)
  assert.equal(quote.excerpt, text)
  assert.equal(quote.from, 0)
  assert.equal(quote.to, text.length)
  assert.equal(read(projectKey, record.id).provenance, 'original')
  assert.equal(read('another-project', other.id).provenance, 'record')
  const edited = write('mem_legacy_changed', { content: '晚班核对时保留九天的恢复副本。', evidenceRole: 'user', sourceRefs: [message] })
  assert.equal(read(projectKey, edited.id).provenance, 'record')
  blockSourceRecall(store.root, { sourceRefs: [{ sourceId: saved.id }] })
  assert.equal(read(projectKey, record.id).provenance, 'record')
  assert.deepEqual(store.history(record.id, [{ scope: 'project', projectKey }])[0].sourceRefs, [message])
})

test('a higher-ranked unrelated record from the same source does not hide a verified handoff', async t => {
  const { selectProjectHandoff } = await import('../host/project-brief.js')
  const { saveSource, readSource } = await import('../host/capture-journal.js')
  const { grantSourceRecall } = await import('../host/source-passages.js')
  const { store, write } = fixture(t)
  const rule = '备份结果需要复核。'
  const progress = '备份停点：新快照已经生成。'
  const next = '下一步：演练恢复。'
  const text = rule + progress + next
  const user = { sessionId: 'shared-message', messageId: 'progress-42', role: 'user', sourceKind: 'user' }
  const saved = saveSource(store.root, { ...user, text, projectKey, at: now - 1 })
  assert.ok(grantSourceRecall(store.root, readSource(store.root, saved.id), projectKey))
  const note = (id, excerpt) => {
    const from = text.indexOf(excerpt)
    return write(id, { content: excerpt, topic: '备份', evidenceRole: 'user',
      sourceRefs: [{ ...user, sourceId: saved.id, from, to: from + excerpt.length, excerpt }] })
  }
  const records = [note('mem_handoff_rule', rule), note('mem_handoff_progress', progress), note('mem_handoff_next', next)]
  const index = { search: () => records.map(record => ({ record })) }
  const result = selectProjectHandoff(store, index, { projectKey, subject: '备份', now, maxTokens: 96, eligible: () => true })
  assert.ok(result, 'the verified progress from the same message remains eligible')
  assert.match(result.text, /新快照已经生成。/)
  assert.match(result.text, /演练恢复。/)
  assert.doesNotMatch(result.text, /需要复核/)
  assert.equal(result.hits.length, 1)
})

test('topic directory stays available while paging and separates pinned decisions from unconfirmed notes',t=>{
  const {store,write}=fixture(t)
  write('mem_rule',{topic:'约定',pinned:true,kind:'decision'})
  write('mem_draft',{topic:'约定',status:'candidate',kind:'decision'})
  write('mem_misc',{topic:'进度'})
  const snapshot=deriveProjectBrief(store,{projectKey,topic:'约定',directory:true,now})
  assert.equal(snapshot.total,2)
  assert.equal(snapshot.directory.length,2)
  assert.equal(snapshot.directory.find(s=>s.name==='约定').count,2)
  assert.deepEqual(snapshot.sections.map(s=>s.id),['rules','unresolved'])
  assert.ok(items(snapshot).every(r=>r.updatedAt===now))
})
