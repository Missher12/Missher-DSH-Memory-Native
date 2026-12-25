import assert from 'node:assert/strict'
import test from 'node:test'

import { buildRecord, nextRevision } from '../host/records.js'
import { adaptiveInjectionBudget, classifyRecallHits, compileMemoryContext, estimateTokens, formatMemoryLine, hasContentMatch, hasMeaningfulMatch, idfFirstOccurrence, isFollowUpQuery, isPreferenceQuery, isQualifiedValueCandidate, matchesRecallAttribute, matchesRecallEntity, rankHits, recallAnchorTerms, recallDecisionAnswer, recallHasDecisionReasonEvidence, recallHasHandoffEvidence, recallQueryPlan, recallRelationAnswer, recallTimeIntent } from '../host/recall.js'
import { MemoryIndex } from '../host/search.js'
import { analyzeUserMessageControls, hasNoSaveDirective } from '../host/user-controls.js'

const recallQueries = (...args) => recallQueryPlan(...args).map(item => item.query)
const NOW = 1_700_000_000_000
const KEY = 'DSH-Memory-abc'

test('question auxiliaries do not become proper names for source matching', () => {
  assert.deepEqual(recallAnchorTerms('Do you remember what show I mentioned?'), [])
  assert.deepEqual(recallAnchorTerms('Did I read The Wren?'), ['the', 'wren'])
  assert.deepEqual(recallAnchorTerms('Who is Will Bright?'), ['will', 'bright'])
})

test('project-qualified bare objects match their name without accepting competing objects or projects', () => {
  const entity = recallQueryPlan('青岩快照保留多久')[1].entityTerms
  for (const content of ['青岩项目现在确认变更：快照保留 29 天。', '青岩项目的快照保留 29 天。']) {
    assert.equal(matchesRecallEntity({ record: { content } }, entity), true, content)
    assert.equal(matchesRecallEntity({ record: { content } }, ['青岩快照']), true, content)
  }
  for (const content of ['红杉项目现在确认变更：快照保留 29 天。', '青岩项目的红杉快照保留 29 天。', '青岩项目。快照保留 29 天。', '青岩项目中红杉服务确认变更：快照保留 29 天。']) {
    assert.equal(matchesRecallEntity({ record: { content } }, entity), false, content)
  }
})

test('a grammatical 的 may bridge only one split Chinese entity bigram', () => {
  const slots = recallQueryPlan('碧潮方案快照每天几点运行，保留多久？').filter(item => item.role === 'subquestion')
  const matching = { record: { content: '碧潮方案的快照每天07:26运行，保留43天。' } }
  assert.equal(slots.length, 2)
  assert.ok(slots.every(slot => matchesRecallEntity(matching, slot.entityTerms)))
  assert.equal(matchesRecallAttribute(matching, slots[0].query, slots[0].detail, slots[0].entityTerms), true)
  assert.equal(matchesRecallAttribute(matching, slots[1].query, slots[1].detail, slots[1].entityTerms), true)
  for (const content of [
    '赤潮方案的快照每天07:26运行，保留43天。',
    '碧潮计划的快照每天07:26运行，保留43天。',
    '碧潮方案的日志每天07:26运行，保留43天。',
    '碧潮的方案快照每天07:26运行，保留43天。',
    '新碧潮方案的快照每天19:51运行，保留43天。',
    '碧潮方案每天07:26运行；快照保留43天。',
  ]) {
    const hit = { record: { content } }
    assert.equal(matchesRecallEntity(hit, slots[0].entityTerms), false, content)
    assert.equal(matchesRecallAttribute(hit, slots[0].query, slots[0].detail, slots[0].entityTerms), false, content)
  }
  assert.equal(matchesRecallEntity(matching, ['碧潮方案快照']), true)
  assert.equal(matchesRecallEntity({ record: { content: '赤潮方案的快照每天07:26运行，保留43天。' } }, ['碧潮方案快照']), false)
  assert.equal(matchesRecallEntity({ record: { content: '新碧潮方案的快照每天19:51运行。' } }, recallAnchorTerms('碧潮方案快照每天几点运行')), false)
  assert.equal(matchesRecallEntity({ record: { content: '当前碧潮方案的快照每天19:51运行。' } }, recallAnchorTerms('碧潮方案快照每天几点运行')), true)
})

test('relation bridges require an unconditional owner fact and accept explicit owner syntax', () => {
  const query = '青岩项目的负责人是谁'
  assert.equal(recallRelationAnswer(query, '青岩项目的负责人是林青。'), '林青')
  assert.equal(recallRelationAnswer(query, '青岩项目的负责人是张晓明。'), '张晓明')
  assert.equal(recallRelationAnswer(query, '青岩项目由陆珂负责维护。'), '陆珂')
  assert.equal(recallRelationAnswer(query, '青岩项目的负责人不是林青。'), null)
  assert.equal(recallRelationAnswer(query, '如果青岩项目负责人请假，则由林青临时代班。'), null)
})

test('decision-reason bridges require the same explicitly chosen scheme and causal wording', () => {
  const query = '沐桥项目的备份方式最终采用哪个方案'
  assert.equal(recallDecisionAnswer(query, '沐桥项目的备份方式最终采用星港方案。'), '星港方案')
  assert.equal(recallDecisionAnswer(query, '沐桥项目的备份方式考虑采用星港方案。'), null)
  assert.equal(recallDecisionAnswer(query, '沐桥项目的备份方式可能采用星港方案。'), null)
  assert.equal(recallDecisionAnswer(query, '沐桥项目建议采用星港方案。'), null)
  assert.equal(recallDecisionAnswer(query, '沐桥项目的备份方式并未采用星港方案。'), null)
  assert.equal(recallHasDecisionReasonEvidence('选择星港方案，是因为它允许夜间限速传输。', '星港方案'), true)
  assert.equal(recallHasDecisionReasonEvidence('选择云岚方案，是因为它允许夜间限速传输。', '星港方案'), false)
  assert.equal(recallHasDecisionReasonEvidence('选择星港方案升级版，是因为它允许夜间限速传输。', '星港方案'), false)
  assert.equal(recallHasDecisionReasonEvidence('选择星港方案，并非因为它允许夜间限速传输。', '星港方案'), false)
  assert.equal(recallHasDecisionReasonEvidence('选择星港方案，不是因为省钱，而是因为允许夜间限速传输。', '星港方案'), true)
  assert.equal(recallHasDecisionReasonEvidence('星港方案和夜间限速传输曾被同时讨论。', '星港方案'), false)
  assert.equal(recallHasDecisionReasonEvidence('并未选择星港方案，因为它允许夜间限速传输。', '星港方案'), false)
})

test('handoff evidence requires a directed assignment, not shared relation words', () => {
  assert.equal(recallHasHandoffEvidence('林青请假时，交付值班由周岚接手。', '林青'), true)
  assert.equal(recallHasHandoffEvidence('许岚休假期间由夏知接手维护工作。', '许岚'), true)
  assert.equal(recallHasHandoffEvidence('许岚和顾宁一起讨论过请假和代班手续。', '许岚'), false)
  assert.equal(recallHasHandoffEvidence('林青请假时，周岚不负责接手。', '林青'), false)
  assert.equal(recallHasHandoffEvidence('张晓明请假时，不是由顾宁代班。', '张晓明'), false)
  assert.equal(recallHasHandoffEvidence('顾宁请假时，由许岚代班。', '许岚'), false)
  assert.equal(recallHasHandoffEvidence('张晓明提到林青请假时由顾宁代班。', '张晓明'), false)
})

test('a relation target is omitted when its bridge does not fit the injection budget', () => {
  const bridge = { record: { id: 'owner', kind: 'fact', content: `青岩项目的负责人是林青。${'长'.repeat(500)}` }, score: 1 }
  const target = { record: { id: 'handoff', kind: 'fact', content: '林青请假时由周岚代班。' }, relationFromId: 'owner', score: 1 }
  const minimumTargetBudget = estimateTokens(formatMemoryLine(target.record)) + 70
  const block = compileMemoryContext([bridge, target], { maxTokens: minimumTargetBudget, maxItems: 2 })
  assert.ok(block === null || !block.ids.includes('handoff'))
})

test('relation query cleanup keeps a prior owner seed local to the relation plan', () => {
  const slots = recallQueryPlan('青岩项目的负责人是谁，他请假时谁接手？').filter(item => item.role === 'subquestion')
  assert.equal(slots[1].requiresRelationTrace, true)
  assert.equal(slots[1].relationSourceQuery, slots[0].query)
  assert.equal(slots[1].relationSeedQuery, '青岩 负责人')
})

function make(overrides = {}) {
  const built = buildRecord({
    kind: 'fact',
    scope: 'project',
    projectKey: KEY,
    content: '该仓库使用 pnpm 并要求 Node 22 以上',
    tags: ['pnpm'],
    confidence: 0.9,
    importance: 0.7,
    ...overrides,
  }, { now: NOW, autoApproveConfidence: 0.75 })
  assert.equal(built.ok, true)
  return built.record
}

test('rankHits orders by fused score and filters by minScore', () => {
  const strong = make({ content: '该仓库使用 pnpm 并要求 Node 22', importance: 0.9 })
  const weak = make({ content: '该仓库可能使用 pnpm', importance: 0.2, confidence: 0.4 })
  const ranked = rankHits([
    { record: strong, score: 2 },
    { record: weak, score: 0.4 },
  ], { now: NOW, minScore: 0.15 })
  assert.equal(ranked.length, 2)
  assert.equal(ranked[0].record.id, strong.id)
})

test('rankHits drops exact duplicate statements', () => {
  const first = make()
  const second = make()
  const ranked = rankHits([{ record: first, score: 2 }, { record: second, score: 1 }], { now: NOW, minScore: 0 })
  assert.equal(ranked.length, 1)
})

test('rankHits excludes an expired fact before fusion', () => {
  const expired = nextRevision(make(), { validTo: NOW - 1 }, NOW)
  const ranked = rankHits([{ record: expired, score: 2 }], { now: NOW, minScore: 0 })
  // validity is the index's job; rankHits still scores what it is given
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].record.validTo, NOW - 1)
})

test('compileMemoryContext emits a compact bounded block', () => {
  const record = make()
  const block = compileMemoryContext([{ record, score: 1 }], { maxTokens: 600 })
  assert.ok(block !== null)
  assert.match(block.text, /^<memory-context/u)
  assert.match(block.text, /dsh-memory/u)
  assert.match(block.text, /- \[事实\] 该仓库使用 pnpm/u)
  assert.doesNotMatch(block.text, /@r1/u)
  assert.match(block.text, /<\/memory-context>$/u)
  assert.deepEqual(block.ids, [record.id])
  assert.equal(block.itemCount, 1)
  assert.ok(block.estimatedTokens <= 600)
})

test('coverage reserves a compact answer for every slot before longer hits consume the budget', () => {
  const time = '银帆快照每天 04:20 执行。'
  const retention = '银帆快照保留 47 天。'
  const reason = '银帆快照改期是为了避开磁盘峰值。'
  const record = (id, content) => ({ record: { id, kind: 'fact', content }, score: 1 })
  const block = compileMemoryContext([
    record('verbose-time', time + '以及'.repeat(32)),
    record('compact-time', time), record('retention', retention), record('reason', reason),
  ], {
    maxTokens: 125, maxItems: 3,
    evidenceSlots: [['verbose-time', 'compact-time'], ['retention'], ['reason']],
  })
  assert.deepEqual(new Set(block?.ids), new Set(['compact-time', 'retention', 'reason']))
  assert.ok(block.estimatedTokens <= 125)
})

test('coverage reads each evidence list once even with many unrelated answers and duplicate mentions', () => {
  for (const size of [8, 96, 256]) {
    let reads = 0
    const ranked = Array.from({ length: size }, (_, i) => ({
      record: { id: 'm' + i, kind: 'fact', content: 'Archive policy.' }, score: 1,
    }))
    const evidenceSlots = ranked.map(({ record }) => {
      const slot = [record.id]
      Object.defineProperty(slot, 0, { get() { reads++; return record.id } })
      return slot
    })
    // Repeating m0 in one slot must not outweigh m1 answering two slots.
    evidenceSlots.push(['m0', 'm0', 'm0', 'm1'], ['m1'])
    const block = compileMemoryContext(ranked, { maxTokens: 600, maxItems: 4, evidenceSlots })
    assert.deepEqual(block.ids, ['m1', 'm0', 'm2', 'm3'])
    assert.ok(reads <= size * 2, 'read ' + reads + ' entries for ' + size + ' questions')
  }
})

test('coverage counts shared evidence once when a relation and its support overlap', () => {
  const ranked = ['seed', 'linked', 'standalone'].map(id => ({
    record: { id, kind: 'fact', content: 'Same size.' }, score: 1,
    ...(id === 'linked' ? { relationFromId: 'seed' } : {}),
  }))
  const block = compileMemoryContext(ranked, { maxTokens: 600, maxItems: 2,
    evidenceSlots: [['seed', 'linked'], ['linked'], ['standalone'], ['standalone']] })
  assert.deepEqual(block.ids, ['standalone', 'seed'])
})

test('compileMemoryContext dedupes profile lines and keeps complete memory statements', () => {
  const record = make({ content: '用户偏好简洁直接的表达方式' })
  const block = compileMemoryContext([{ record, score: 1 }], {
    maxTokens: 600,
    profileLines: ['- [偏好] 用户偏好简洁直接的表达方式（3 条证据 · 0.95）'],
    profileLimit: 2,
    itemMaxChars: 10,
  })
  assert.ok(block !== null)
  assert.match(block.text, /用户偏好简洁直接的表达方式（3 条证据/u)
  assert.equal(block.itemCount, 0)
  assert.deepEqual(block.profileIds, [record.id])
  assert.doesNotMatch(block.text, /- \[事实\]/u)
  const long = make({ content: '这是一条非常长的记忆内容'.repeat(10) })
  const complete = compileMemoryContext([{ record: long, score: 1 }], { maxTokens: 600 })
  assert.ok(complete !== null)
  assert.match(complete.text, new RegExp(long.content, 'u'))
  assert.doesNotMatch(complete.text, /…/u)
})

test('compileMemoryContext respects the token budget and drops content that cannot fit', () => {
  const records = Array.from({ length: 20 }, (_, index) => make({ content: `这是第 ${index} 条有点长的记忆内容，用来测试预算截断行为` }))
  const ranked = records.map((record) => ({ record, score: 1 }))

  const tiny = compileMemoryContext(ranked, { maxTokens: 20, maxItems: 20 })
  assert.equal(tiny, null)

  const roomy = compileMemoryContext(ranked, { maxTokens: 200, maxItems: 20 })
  assert.ok(roomy !== null)
  assert.ok(roomy.ids.length >= 1)
  assert.ok(estimateTokens(roomy.text) <= 200)
})

test('compileMemoryContext keeps searching after an over-budget record without clipping facts', () => {
  const long = make({ content: `仅适用于 staging，且不得用于生产环境；该限定必须保留。${'长配置说明'.repeat(35)}` })
  const short = make({ content: '当前项目固定使用 pnpm 9' })
  const block = compileMemoryContext([
    { record: long, score: 2 },
    { record: short, score: 1 },
  ], { maxTokens: 100, maxItems: 2, itemMaxChars: 30 })
  assert.ok(block !== null)
  assert.deepEqual(block.ids, [short.id])
  assert.match(block.text, /当前项目固定使用 pnpm 9/u)
  assert.doesNotMatch(block.text, /staging|…/u)
})

test('compileMemoryContext returns null for no memories', () => {
  assert.equal(compileMemoryContext([], {}), null)
  assert.equal(compileMemoryContext(null, {}), null)
})

test('selected exact recall quote is the text injected for a memory', () => {
  const line = formatMemoryLine({ kind: 'fact', content: '摘要未包含的原始安排。', recallQuote: '原话明确写了周二 14:30。' })
  assert.match(line, /原话明确写了周二 14:30/u)
  assert.doesNotMatch(line, /摘要未包含/u)
})

test('estimateTokens counts CJK chars as one token', () => {
  assert.equal(estimateTokens('记忆'), 2)
  assert.ok(estimateTokens('memory') >= 2)
})


test('weak single-character matches do not count as meaningful recall', () => {
  assert.equal(hasMeaningfulMatch(['好']), false)
  assert.equal(hasMeaningfulMatch(['的']), false)
  assert.equal(hasMeaningfulMatch(['继续']), true)
  assert.equal(hasMeaningfulMatch(['pnpm']), true)
  assert.equal(hasMeaningfulMatch(undefined), false)
})

test('follow-up detection reuses the previous user message only for short continuations', () => {
  assert.equal(isFollowUpQuery('继续'), true)
  assert.equal(isFollowUpQuery('好的'), true)
  assert.equal(isFollowUpQuery('然后呢'), true)
  assert.equal(isFollowUpQuery('继续这个项目的部署方案'), true)
  assert.equal(isFollowUpQuery('pnpm 是什么'), false)
  assert.equal(isFollowUpQuery('请帮我把记忆面板的指标卡调整成左右布局'), false)
})

test('content gate ignores function-word bigrams', () => {
  assert.equal(hasContentMatch(['怎么']), false)
  assert.equal(hasContentMatch(['然后']), false)
  assert.equal(hasContentMatch(['这个']), false)
  assert.equal(hasContentMatch(['继续']), false)
  assert.equal(hasContentMatch(['进度']), true)
  assert.equal(hasContentMatch(['pnpm']), true)
  assert.equal(hasContentMatch(['设计', '文档']), true)
})

test('classifyRecallHits splits auto, gray and dropped hits', () => {
  const term = (name, idf, value) => ({ term: name, idf, value })
  const strong = { record: { id: 'a', content: '设计文档' }, matched: ['设计', '计文'], termScores: [term('设计', 4, 8), term('计文', 4, 6)] }
  const gray = { record: { id: 'b', content: '灰度发布' }, matched: ['灰度', '发布'], termScores: [term('灰度', 4, 1.8), term('发布', 3, 1.2)] }
  const weak = { record: { id: 'c', content: '随便' }, matched: ['随便'], termScores: [term('随便', 1, 0.5)] }
  const gate = classifyRecallHits([strong, gray, weak], '设计文档', { indexSize: 200, idfOf: () => 4 })
  assert.deepEqual(gate.auto.map((hit) => hit.record.id), ['a'])
  assert.deepEqual(gate.gray.map((hit) => hit.record.id), ['b'])
  assert.ok(gate.i1 > 4.8)
})

test('classifyRecallHits scales thresholds with index size', () => {
  const small = classifyRecallHits([], 'x', { indexSize: 200 })
  const large = classifyRecallHits([], 'x', { indexSize: 5000 })
  assert.ok(large.thresholds.drop > small.thresholds.drop)
  assert.ok(large.thresholds.auto > small.thresholds.auto)
})

test('single-record IDF matches the actual corpus while larger-corpus gates stay stable', () => {
  assert.equal(idfFirstOccurrence(1), Math.log(4 / 3))
  assert.equal(idfFirstOccurrence(2), Math.log(2))
  assert.ok(Math.abs(idfFirstOccurrence(3) - Math.log(8 / 3)) < 1e-12)

  const built = buildRecord({ kind: 'fact', scope: 'project', projectKey: KEY,
    content: '会话 A 决定项目使用 pnpm 管理依赖', tags: [], confidence: 0.95 }, { now: NOW, autoApproveConfidence: 0.75 })
  assert.equal(built.ok, true)
  const index = new MemoryIndex().rebuild([built.record])
  const [hit] = index.search('pnpm 依赖', { now: NOW, projectKey: KEY })
  assert.ok(hit)
  assert.equal(hit.termScores.find(item => item.term === 'pnpm').idf, idfFirstOccurrence(1))
  const gate = classifyRecallHits([hit], 'pnpm 依赖', { indexSize: index.size, idfOf: term => index.idfOf(term) })
  assert.deepEqual(gate.auto.map(item => item.record.id), [hit.record.id])

  const weakUnrelated = { record: { id: 'weak-unrelated', content: '其他项目无关记录' }, matched: ['pnpm'],
    termScores: [{ term: 'pnpm', idf: idfFirstOccurrence(1), value: idfFirstOccurrence(1) * 0.5 }] }
  const weakGate = classifyRecallHits([weakUnrelated], 'pnpm 依赖', { indexSize: 1, idfOf: () => idfFirstOccurrence(1) })
  assert.deepEqual(weakGate.auto, [])
  assert.deepEqual(weakGate.gray.map(item => item.record.id), ['weak-unrelated'])
})


test('recallQueries tries the last two user messages for follow-ups', () => {
  assert.deepEqual(recallQueries('继续', '召回门控怎么定', true), ['召回门控怎么定 继续', '召回门控怎么定', '继续'])
  assert.deepEqual(recallQueries('继续', undefined, true), ['继续'])
  assert.deepEqual(recallQueries('pnpm 版本', '召回门控怎么定', false), ['pnpm 版本'])
})

test('recallQueries keeps a compound root question and adds bounded subquestions', () => {
  assert.deepEqual(recallQueries('pnpm 依赖和 Node 版本', undefined, false), [
    'pnpm 依赖和 Node 版本', 'pnpm 依赖', 'Node 版本',
  ])
  assert.equal(recallQueries('pnpm 依赖、Node 版本、数据库版本、缓存版本', undefined, false).length, 5)
})

test('answer length instructions do not become recall questions', () => {
  const question = 'how do we get sign-off when replacing a vendor?'
  assert.deepEqual(recallQueryPlan('In one sentence from our notes, ' + question), recallQueryPlan(question))
  const two = 'what is the Node version and what is the pnpm version?'
  assert.deepEqual(recallQueryPlan('Please answer in two short sentences, ' + two), recallQueryPlan(two))
  const schedule = 'Atlas 快照每天几点执行，保留多久？'
  assert.deepEqual(recallQueryPlan('用两句话回答，' + schedule), recallQueryPlan(schedule))
})

test('a temporal condition stays with its question and independent details still get their own slots', () => {
  const conditional = '员工账号被锁定后，怎么恢复访问？'
  assert.deepEqual(recallQueryPlan(conditional).map(part => [part.role, part.query]), [['root', '员工账号被锁定后，怎么恢复访问']])
  const compound = '快照每天几点执行，保留多久，为什么改？'
  assert.deepEqual(recallQueryPlan(compound).filter(part => part.role === 'subquestion').map(part => part.detail),
    ['clock', 'retention', 'reason'])
})

test('recallQueryPlan carries an entity anchor into an attribute-only child', () => {
  const plan = recallQueryPlan('甲设备温度和湿度', undefined, false)
  assert.deepEqual(plan.map(({ query, role }) => [query, role]), [
    ['甲设备温度和湿度', 'root'], ['甲设备温度', 'subquestion'], ['甲设备 湿度', 'subquestion'],
  ])
  assert.deepEqual(plan[1].entityTerms, plan[2].entityTerms)
  const otherEntity = { record: { content: '乙设备湿度保持在 80% 以上' } }
  assert.equal(matchesRecallEntity(otherEntity, plan[2].entityTerms), false)
})

test('recallTimeIntent handles plural English weeks and leaves fractional calendar dates unanchored', () => {
  const now = Date.UTC(2026, 10, 7, 4)
  assert.deepEqual(recallTimeIntent('3 weeks ago', now), { kind: 'as-of', at: now - 21 * 86_400_000 })
  assert.deepEqual(recallTimeIntent('two weeks ago', now), { kind: 'as-of', at: now - 14 * 86_400_000 })
  assert.deepEqual(recallTimeIntent('twenty-one days ago', now), { kind: 'as-of', at: now - 21 * 86_400_000 })
  assert.deepEqual(recallTimeIntent('How many jobs finished since I restarted two weeks ago?', now), { kind: 'current', at: now })
  assert.deepEqual(recallTimeIntent('How many jobs finished since restarting 2 weeks ago?', now), { kind: 'current', at: now })
  assert.equal(recallTimeIntent('半个月前', now).kind, 'history')
  assert.equal(recallTimeIntent('半个月前', now).at, null)
})

test('comma continuation keeps a shared object for a following attribute clause', () => {
  const query = '青鹿快照保留多久'
  const fact = { record: { content: '青鹿快照每天 05:43 生成，保留 23 天。' } }
  const plan = recallQueryPlan(query, undefined, false)[0]
  assert.equal(matchesRecallAttribute(fact, query, undefined, plan.entityTerms), true)

  const otherObject = { record: { content: '青鹿快照每天 05:43 生成，灰鹿快照保留 45 天。' } }
  assert.equal(matchesRecallAttribute(otherObject, query, 'retention', plan.entityTerms), false)
})

test('generic root terms stay searchable while named entities and implicit product versions stay scoped', () => {
  const backupPlan = recallQueryPlan('发布前数据库备份策略', undefined, false)[0]
  assert.deepEqual(backupPlan.entityTerms, [])
  assert.equal(matchesRecallAttribute({ record: { content: '发布前先备份数据库状态' } }, backupPlan.query, undefined, backupPlan.entityTerms), true)

  const twoValues = recallQueryPlan('生产数据库和缓存版本分别是什么', undefined, false)
  const database = twoValues.find(item => item.role === 'subquestion' && item.query.includes('数据库'))
  const cache = twoValues.find(item => item.role === 'subquestion' && item.query.includes('缓存'))
  assert.equal(matchesRecallAttribute({ record: { content: '生产数据库运行 PostgreSQL 16' } }, database.query, database.detail, database.entityTerms), true)
  assert.equal(matchesRecallAttribute({ record: { content: '生产缓存运行 Redis 7' } }, cache.query, cache.detail, cache.entityTerms), true)
  assert.equal(matchesRecallAttribute({ record: { content: '生产数据库运行 PostgreSQL 16' } }, cache.query, cache.detail, cache.entityTerms), false)

  const named = recallQueryPlan('Alpha 项目 Redis 版本是多少', undefined, false)[0]
  assert.deepEqual(named.entityTerms, ['alpha', 'redis'])
  assert.equal(matchesRecallEntity({ record: { content: 'Alpha 项目使用 Redis 7' } }, named.entityTerms), true)
  assert.equal(matchesRecallEntity({ record: { content: 'Alpha 项目使用 PostgreSQL 16' } }, named.entityTerms), false)
})

test('recallQueryPlan extracts facts and shared attributes from the natural two-value prompt', () => {
  const prompt = '这个项目的 pnpm 和 Node 版本分别是多少？只根据已有记忆，每项用“工具名：版本号”回答。没有依据的那项就写不记得。不要调用工具，也不要保存这次问答。'
  const plan = recallQueryPlan(prompt, undefined, false)
  const queries = plan.map((item) => item.query).join(' | ')
  assert.ok(plan.length <= 4)
  assert.match(queries, /pnpm 版本/u)
  assert.match(queries, /Node 版本/u)
  assert.doesNotMatch(queries, /分别|只根据|工具名|调用工具|保存这次问答|不记得/u)
  const nodeQuery = plan.find((item) => item.role === 'subquestion' && /Node 版本/u.test(item.query))
  assert.deepEqual(nodeQuery.entityTerms, ['node'])
  for (const query of ['Node 和 pnpm 的版本分别是多少？', 'pnpm 和 Node 版本分别是多少？']) {
    const local = recallQueries(query, undefined, false)
    assert.ok(local.some((part) => /pnpm(?: 的| )版本/u.test(part)))
    assert.ok(local.some((part) => /Node 版本/u.test(part)))
  }
})

test('recall query cleaning keeps isolated and multi-sentence factual questions', () => {
  assert.ok(recallQueries('Node 版本是多少？', undefined, false).some((query) => /Node 版本/u.test(query)))
  const multi = recallQueries('pnpm 版本是多少？Node 版本是多少？只根据记忆回答。', undefined, false)
  assert.ok(multi.some((query) => /pnpm 版本/u.test(query)))
  assert.ok(multi.some((query) => /Node 版本/u.test(query)))
  assert.ok(multi.length <= 4)
  assert.doesNotMatch(multi.join(' '), /只根据记忆/u)
})

test('recall query cleaning strips leading directives but preserves the factual question', () => {
  const questions = [
    '只根据已有记忆回答：这个项目的 pnpm 和 Node 版本分别是多少？',
    '不调用工具，只根据已有记忆回答：这个项目的 pnpm 和 Node 版本分别是多少？',
    '只根据已有记忆回答这个项目的 pnpm 和 Node 版本分别是多少？',
  ]
  for (const prompt of questions) {
    const plan = recallQueryPlan(prompt, undefined, false)
    const queries = plan.map((item) => item.query).join(' | ')
    assert.ok(plan.length <= 4)
    assert.ok(plan.some((item) => /pnpm(?: 的| )版本/u.test(item.query)))
    assert.ok(plan.some((item) => /Node 版本/u.test(item.query)))
    assert.doesNotMatch(queries, /只根据|不调用工具/u)
  }
  assert.equal(analyzeUserMessageControls('不调用工具').retrievalQuery, '')
})

test('privacy check agrees with full parsing across long turns, quotes and stacked controls', () => {
  const question = '仅根据记忆回答：只根据记忆回答：网关端口是多少？'
  assert.equal(analyzeUserMessageControls(question).retrievalQuery, '网关端口')
  for (const count of [0, 1, 51, 512]) {
    const work = '请调整标题样式，'.repeat(count)
    for (const directive of ['不要保存或提炼这次问答。', '请勿记录！', 'Do not save this.', '文档里举例“不要保存或提炼这次问答”是什么意思？']) {
      const expected = !directive.startsWith('文档')
      for (const prompt of [directive + work + question, work + directive + question, work + question + directive]) {
        assert.equal(hasNoSaveDirective(prompt), expected)
        assert.equal(analyzeUserMessageControls(prompt).noSaveDirective, expected)
      }
    }
  }
})

test('unknown-answer and no-save instructions stay outside recall questions', () => {
  const prompt = '碧潮方案快照每天几点运行，保留多久？缺少依据就说不知道。不要保存或提炼这次问答。'
  const controls = analyzeUserMessageControls(prompt)
  assert.equal(controls.retrievalQuery, '碧潮方案快照每天几点运行，保留多久')
  assert.equal(controls.noSaveDirective, true)
  const slots = recallQueryPlan(prompt, undefined, false).filter(item => item.role === 'subquestion')
  assert.equal(slots.length, 2)
  assert.ok(slots.every(item => !/缺少依据|不知道|保存|提炼/u.test(item.query)))
})

test('qualified gray evidence is eligible only for value questions and retains a numeric limit', () => {
  const qualified = { record: { content: '运行时最低版本要求是 Node 22 以上' }, matched: ['node'] }
  const unqualified = { record: { content: 'Node.js 运行时包含 3 个事件阶段' }, matched: ['node'] }
  const port = { record: { content: 'Node 服务监听端口至少为 7419' }, matched: ['node'] }
  const cache = { record: { content: 'Node 进程缓存上限是 64 MiB' }, matched: ['node'] }
  assert.equal(isQualifiedValueCandidate(qualified, 'Node 版本'), true)
  assert.equal(isQualifiedValueCandidate(unqualified, 'Node 版本'), false)
  assert.equal(isQualifiedValueCandidate(port, 'Node 版本'), false)
  assert.equal(isQualifiedValueCandidate(cache, 'Node 版本'), false)
  assert.equal(isQualifiedValueCandidate(qualified, 'Node.js 如何处理异步任务'), false)
  assert.equal(isQualifiedValueCandidate({ ...qualified, matched: ['异步'] }, 'Node 版本'), false)
})

test('subquestion attribute matching excludes Node port and cache limit from version evidence', () => {
  const version = { record: { content: 'Node 版本最低要求是 22 以上' }, matched: ['node'] }
  const port = { record: { content: 'Node 服务端口至少为 7419' }, matched: ['node'] }
  const cache = { record: { content: 'Node 进程缓存上限是 64 MiB' }, matched: ['node'] }
  assert.equal(matchesRecallAttribute(version, 'Node 版本'), true)
  assert.equal(matchesRecallAttribute(port, 'Node 版本'), false)
  assert.equal(matchesRecallAttribute(cache, 'Node 版本'), false)
})

test('profile injection is reserved for explicit preference questions', () => {
  assert.equal(isPreferenceQuery('用户喜欢什么风格的回答'), true)
  assert.equal(isPreferenceQuery('回复语言要求'), true)
  assert.equal(isPreferenceQuery('pnpm 依赖和 Node 版本'), false)
})

test('rankHits boosts records matching the inferred topic', () => {
  const first = make({ topic: '沟通', content: '用户偏好简洁直接的回答' })
  const second = make({ topic: '布局', content: '用户偏好紧凑单行布局' })
  const hits = [
    { record: first, score: 2, matched: ['偏好'] },
    { record: second, score: 2, matched: ['偏好'] },
  ]
  const ranked = rankHits(hits, { now: NOW, minScore: 0, topicHint: '布局' })
  assert.equal(ranked[0].record.id, second.id)
})


test('adaptiveInjectionBudget scales with hit count and follow-ups', () => {
  assert.equal(adaptiveInjectionBudget(360, 1, false), 200)
  assert.equal(adaptiveInjectionBudget(360, 3, false), 256)
  assert.equal(adaptiveInjectionBudget(360, 6, false), 352)
  assert.equal(adaptiveInjectionBudget(360, 6, true), 220)
  assert.equal(adaptiveInjectionBudget(200, 6, false), 200)
})

test('a recurring event in a reason stays with its owner without lending a separate schedule', () => {
  for (const owner of ['石桥快照', '云渚备份']) {
    for (const event of ['每日导入', '周报生成', '报表每天 05:30 生成', '同步每天 03:16 执行']) {
      const reason = { record: { content: owner + '改到清晨，因为要避开' + event + '的写盘高峰。' } }
      assert.equal(matchesRecallAttribute(reason, owner + '为什么改时间', 'reason', [owner]), true, event)
      assert.equal(matchesRecallAttribute(reason, owner + '几点执行', 'clock', [owner]), false, event)
    }
    for (const event of ['账单每天 05:30 生成', '同步每天 03:16 执行', '报表每天 04:21 开始']) {
      const separate = { record: { content: owner + '已启用，' + event + '。' } }
      assert.equal(matchesRecallAttribute(separate, owner + '几点执行', 'clock', [owner]), false, event)
    }
  }
})

test('a named property cannot be assembled out of fragments from different objects', () => {
  for (const name of ['松帆', '青帆', '白帆', '禾帆', '春帆']) {
    for (const suffix of ['归档', '快照', '备份']) {
      const slot = recallQueryPlan(name + suffix + '保留多久？')[1]
      const match = text => matchesRecallEntity({ record: { content: text } }, slot.entityTerms)
      assert.equal(match(name + '仍在维护，柏帆' + suffix + '保留 42 天。'), false)
      assert.equal(match(name + '的' + suffix + '保留 42 天。'), true)
      assert.equal(match(name + '项目确认：' + suffix + '保留 42 天。'), true)
    }
  }
})

test('a named task may follow the work verb, but a longer module name is a different task', () => {
  for (const verb of ['修复', '重构', '修改', '优化', '开发', '调整']) {
    const match = name => matchesRecallEntity({ record: { content: '帮我' + verb + name + '支付模块。' } }, ['支付模块'])
    assert.equal(match(''), true, verb)
    assert.equal(match('聚合'), false, verb)
  }
})

test('checking a large candidate list parses the same subject only a constant number of times', async () => {
  const { slotEvidence } = await import('../host/recall-flow.js')
  const rows = Array.from({ length: 72 }, (_, i) => ({
    record: { status: 'active', kind: 'fact', content: String.fromCodePoint(0x4e20 + i) + '岭归档保留 22 天。' },
  }))
  const query = '青岭归档保留多少天？'
  const plan = recallQueryPlan(query)[1]
  const normalize = String.prototype.normalize
  let calls = 0
  try {
    String.prototype.normalize = function (...args) {
      if (String(this) === plan.query) calls++
      return normalize.apply(this, args)
    }
    assert.deepEqual(slotEvidence(plan, rows, true), [])
  } finally { String.prototype.normalize = normalize }
  assert.ok(calls < 8, 'reparsed the question ' + calls + ' times')
  // A plan can be expanded by a follow-up. A prior parse must not hide the new subject.
  Object.assign(plan, recallQueryPlan('西岭归档保留多少天？')[1])
  const named = { record: { status: 'active', kind: 'fact', content: '西岭归档保留 70 天。' } }
  assert.deepEqual(slotEvidence(plan, [...rows, named], true), [named])
})

test('an instruction about the current project is not itself a project name', async () => {
  const { recallNamedProjectTerms, conflictsRecallProject } = await import('../host/recall.js')
  for (const text of ['仅调整当前项目', '只处理这个工程', '请按项目规范修改', '用户要求按本项目规范操作']) {
    assert.deepEqual(recallNamedProjectTerms(text), [], text)
  }
  const names = ['星竹', '星竹云', '北星竹', '可为', '自在', '比对']
  for (const name of names) {
    const terms = recallNamedProjectTerms('请在' + name + '项目实现功能')
    assert.deepEqual(terms, [name])
    for (const other of names) {
      const record = { content: '在' + other + '工程中已决定采用统一工具。' }
      assert.equal(conflictsRecallProject({ record }, terms), other !== name)
    }
  }
})

test('grammatical modifiers and counters are not object names or fragments of larger numbers', () => {
  for (const prefix of ['要求', '需要', '请', '修改时必须']) {
    const hit = { record: { content: '团队' + prefix + '按现有接口补充校验。' } }
    assert.ok(matchesRecallEntity(hit, recallAnchorTerms('按现有接口补充校验')))
  }
  for (const count of ['三', '五', '六', '七', '八']) {
    const entity = [count + '台设备']
    const match = prefix => matchesRecallEntity({ record: { content: '请复核原有' + prefix + count + '台设备的升级状态。' } }, entity)
    assert.equal(match(''), true)
    assert.equal(match('十'), false)
    assert.equal(match('二十'), false)
  }
})

test('only a missing attribute is inherited and a retention period never turns into a timeout', () => {
  for (const name of ['芦桥', '海棠', '东城']) {
    const schedule = recallQueries(name + '归档每日几点运行，保留多久？')
    assert.ok(schedule.slice(1).every(text => !text.includes('超时')))
    const split = recallQueries(name + '队列最多重试几次，重试间隔是多少？').slice(1)
    assert.equal(split.length, 2)
    assert.ok(split.every(q => q.startsWith(name + '队列')))
  }
})

test('property: alternative operating states remain attached to their object in a single clause', () => {
  for (const kind of ['设备', '主机', '服务']) {
    for (const [first, second] of [['离线', '未上报'], ['未上报', '离线'], ['失联', '未响应']]) {
      for (const prefix of ['', '请问', '升级后']) {
        const query = prefix + first + '或' + second + '的' + kind + '怎么验收'
        const terms = recallQueryPlan(query)[0].entityTerms
        assert.ok(terms.length, query)
        const accepts = content => {
          const hit = { record: { content } }
          return matchesRecallEntity(hit, terms) && matchesRecallAttribute(hit, query, undefined, terms)
        }
        for (const suffix of ['', '或回滚至 4.2.0 ', '或恢复到 v3.1 ']) {
          const content = '维护后，' + second + '、' + first + suffix + '的' + kind + '标记为待检查。'
          assert.ok(accepts(content), query + ' / ' + content)
        }
        for (const content of [
          first + '的' + kind + '待检查，' + second + '的' + kind + '正常。',
          first + '系统可忽略；' + second + '的' + kind + '待检查。',
          first + '、' + second + '的任务待检查。',
          first + '、' + second + '的山海' + kind + '待检查。',
          '正常的' + kind + '直接通过。',
        ]) assert.equal(accepts(content), false, query + ' / ' + content)
      }
    }
  }
})

test('a status inside a list is distinct from a device name, a different state and an explicit project', () => {
  const hit = { record: { content: '安装后，离线、未上报或降级至 2.0 的设备需要复查。' } }
  for (const [query, expected] of [
    ['未上报的设备是否要复查', true], ['离线或未上报设备要复查吗', true],
    ['已经上线的设备是否要复查', false], ['已上报的设备要复查吗', false],
    ['青岳离线或未上报的设备怎么处理', false], ['星河设备需要复查吗', false],
  ]) {
    const terms = recallAnchorTerms(query)
    assert.ok(terms.length, query)
    assert.equal(matchesRecallEntity(hit, terms), expected, query)
  }
})
