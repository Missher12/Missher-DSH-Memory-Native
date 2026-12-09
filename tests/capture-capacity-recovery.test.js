import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import { CapturePipeline } from '../host/capture.js'
import { requestOutputCapacity } from '../host/capture-budget.js'
import { captureTaskIdOf, readTurnIntakes, readCaptureTasks, updateCaptureTask, writeCaptureTask } from '../host/capture-journal.js'
import { resolveConfig } from '../host/config.js'
import { MemoryIndex } from '../host/search.js'
import { MemoryStore } from '../host/store.js'

const NOW = 1_800_000_000_000

test('unconfirmed and unusable receipts cannot reopen a route that exhausted its output without text', () => {
  const route = { provider: 'qa', model: 'reasoning-model', reasoningEffort: 'high' }
  const group = { sessionId: 's', projectKey: 'project', turnKey: 'turn-1' }
  const empty = { ...group, route, callState: 'completed', lastCallAt: 2, resultFinishKind: 'max-tokens', requestMaxTokens: null }
  const usable = { route, callState: 'completed', lastCallAt: 3, status: 'done', resultFinishKind: 'stop',
    resultText: '{"memories":[],"complete":true}', result: { items: 0, applied: 0, complete: true, truncated: false } }
  const inconclusive = [
    { ...usable, callState: 'unknown', resultFailureCode: 'TRANSPORT' },
    { ...usable, callState: 'requested' },
    { ...usable, callState: 'not-sent' },
    { ...usable, resultFinishKind: 'stop', resultText: '', status: 'failed', result: undefined },
    { ...usable, resultFinishKind: 'max-tokens', resultText: 'incomplete prose',
      status: 'partial', result: { items: 0, applied: 0, truncated: true } },
    { ...usable, resultText: 'invalid JSON', resultParseFailed: true },
    { ...usable, route: { ...route, reasoningEffort: 'low' } },
  ]
  for (const receipt of inconclusive) {
    for (const rows of [[empty, receipt], [receipt, empty], [{ ...usable, lastCallAt: 1 }, receipt, empty]]) {
      const capacity = requestOutputCapacity(rows)
      assert.deepEqual(capacity({ ...group, route }), { maxTokens: undefined, blocked: true })
      assert.deepEqual(capacity({ ...group, route, singleRequest: true, outputTokenLimit: 4096 }), { maxTokens: 4096, blocked: false })
    }
  }
  assert.deepEqual(requestOutputCapacity([usable, empty, ...inconclusive])({ ...group, route }), { maxTokens: undefined, blocked: false })
})

function setup(t, stream, { index = new MemoryIndex(), maxInputTokens } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-capacity-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new MemoryStore({ root, clock: () => NOW }).open()
  const reports = []
  const pipeline = new CapturePipeline({ store, index,
    config: resolveConfig({ capture: { minTurnChars: 0, maxCallsPerDay: 50 }, extraction: { maxOutputTokens: 800, maxInputTokens } }),
    clock: () => NOW, ctx: { get: () => ({ resolveModelInfo: async () => ({}), stream }) },
    onExtraction: value => reports.push(value),
  })
  t.after(() => pipeline.dispose())
  const feed = async (text, seq = 1) => {
    const session = { id: 'capacity-session', header: { cwd: '/tmp/capacity-project' }, requestHeader: () => ({ config: { provider: 'qa', model: 'reasoning-model' } }) }
    pipeline.observe(session, { type: 'user/message', seq, time: NOW, data: { id: `msg-${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    pipeline.observe(session, { type: 'turn/end', seq: seq + 1, time: NOW, data: { reason: { kind: 'completed' } } })
    await pipeline.flush()
  }
  return { root, store, pipeline, feed, reports }
}

function queueSibling(root, parent) {
  const { sessionId, projectKey, turnKey, sourceIds, route, segment } = parent
  const id = captureTaskIdOf({ sessionId, turnKey, sourceIds, segmentIndex: segment.index + 1, total: segment.total + 1 })
  return writeCaptureTask(root, { id, sessionId, projectKey, turnKey, sourceIds, route, createdAt: NOW,
    segment: { ...segment, index: segment.index + 1, total: segment.total + 1 }, status: 'pending', callState: 'not-sent', attempts: 0 })
}

test('a stalled route only offers the action that can change its capacity', async t => {
  let searches = 0
  const index = new MemoryIndex()
  const search = index.search.bind(index)
  index.search = (...args) => { searches++; return search(...args) }
  const requests = []
  const { root, feed, pipeline } = setup(t, async function* ({ maxTokens }) {
    requests.push(maxTokens)
    if (requests.length === 1) yield { type: 'finish', reason: { kind: 'max-tokens' }, usage: { outputTokens: 800 } }
    else {
      yield { type: 'text-delta', text: '{"memories":[],"complete":true}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }, { index })
  await feed('样本甲的发布流程每周一执行。')
  const searchesAfterFirstCall = searches
  queueSibling(root, readCaptureTasks(root)[0])
  await pipeline.resume()
  const [partial, waiting] = readCaptureTasks(root)
  const inspect = id => pipeline.status().tasks.find(task => task.id === id)
  assert.equal(inspect(partial.id).recovery.eligible, true)
  assert.equal(inspect(waiting.id).recovery.eligible, false)
  assert.equal(inspect(waiting.id).waitReason, 'output-capacity')
  assert.equal(pipeline.retry(waiting.id, { expectedRevision: waiting.revision }).ok, false)
  for (let i = 0; i < 4; i++) await pipeline.resume()
  assert.equal(readCaptureTasks(root).find(task => task.id === waiting.id).revision, waiting.revision)
  assert.equal(searches, searchesAfterFirstCall, 'blocked work does not build another extraction prompt')
  assert.deepEqual(requests, [undefined])
  assert.equal(pipeline.retry(partial.id, { expectedRevision: partial.revision }).ok, true)
  await pipeline.flush()
  assert.deepEqual(requests, [undefined, undefined, undefined], 'each request uses the host model default')
  assert.ok(readCaptureTasks(root).every(task => task.status === 'done'))
})

test('empty terminal output stays in its own turn while the same route completes an independent turn', async t => {
  let calls = 0
  const { root, feed, reports, store } = setup(t, async function* () {
    calls++
    if (calls === 1) {
      yield { type: 'reasoning-delta', text: 'reasoning that consumed the allowance' }
      yield { type: 'finish', reason: { kind: 'max-tokens' }, usage: { inputTokens: 200, outputTokens: 800, totalTokens: 1000 } }
    } else {
      yield { type: 'text-delta', text: '{"memories":[{"op":"ADD","kind":"fact","scope":"project","content":"项目发布日为星期三","confidence":0.96}],"complete":true}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })
  await feed('这是一项待提炼的项目事实。'.repeat(300))
  await feed('另一轮独立事实：项目发布日为星期三。', 3)
  const tasks = readCaptureTasks(root)
  assert.equal(calls, 2, 'only the original and the new independent turn are sent')
  assert.equal(tasks.length, 2)
  assert.equal(tasks[0].status, 'partial')
  assert.equal(tasks[0].resultFinishKind, 'max-tokens')
  assert.equal(tasks[0].resultUsage.totalTokens, 1000)
  assert.ok(tasks[0].reasoningChars > 0)
  assert.equal(tasks[0].attempts, 1)
  assert.deepEqual(tasks[0].continuationTaskIds ?? [], [])
  assert.equal(tasks[1].status, 'done')
  assert.equal(tasks[1].callState, 'completed')
  assert.equal(reports[0].usage.totalTokens, 1000)
  assert.ok(store.listAll().some(row => row.content === '项目发布日为星期三'))
})

test('a later healthy receipt releases only unsent ranges of the blocked turn', async t => {
  let calls = 0
  const { root, feed, pipeline } = setup(t, async function* () {
    calls++
    if (calls === 1) yield { type: 'finish', reason: { kind: 'max-tokens' } }
    else {
      yield { type: 'text-delta', text: '{"memories":[],"complete":true}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }, { maxInputTokens: 1000 })
  await feed('第一轮需要核对范围的各个独立分段。'.repeat(850))
  const [empty, ...waiting] = readCaptureTasks(root)
  assert.ok(waiting.length >= 2)
  assert.equal(calls, 1)
  assert.ok(waiting.every(task => task.turnKey === empty.turnKey && task.callState === 'not-sent'))
  await feed('另一个新任务提供真实项目资料，安排每周一确认交接。', 3)
  await pipeline.resume()
  const settled = readCaptureTasks(root)
  assert.deepEqual(settled.find(row => row.id === empty.id), empty)
  assert.equal(calls, waiting.length + 2)
  assert.ok(settled.filter(row => row.id !== empty.id).every(row => row.status === 'done' && row.attempts === 1))
})

test('explicit recovery preserves the old receipt and sends one missing range with the host model default', async t => {
  const budgets = []
  const { root, feed, pipeline } = setup(t, async function* ({ maxTokens }) {
    budgets.push(maxTokens)
    if (budgets.length === 1) yield { type: 'finish', reason: { kind: 'max-tokens' }, usage: { outputTokens: 800 } }
    else {
      yield { type: 'text-delta', text: '{"memories":[],"complete":true}' }
      yield { type: 'finish', reason: { kind: 'stop' }, usage: { outputTokens: 30 } }
    }
  })
  await feed('历史段没有新增长期事实，保留来源用于核验。')
  const old = readCaptureTasks(root)[0]
  updateCaptureTask(root, old.id, { completionDepth: 2 })
  assert.equal(pipeline.retry(old.id).ok, true)
  assert.equal(pipeline.retry(old.id).ok, true, 'repeated UI/RPC request reuses the recovery child')
  await pipeline.flush()
  const tasks = readCaptureTasks(root)
  assert.deepEqual(budgets, [undefined, undefined])
  assert.equal(tasks.length, 2)
  assert.ok(tasks.every(t => t.status === 'done'))
  assert.equal(tasks[0].attempts, 1)
  assert.equal(tasks[0].resultUsage.outputTokens, 800)
  assert.equal(tasks[1].recoveryOf, old.id)
  assert.equal(pipeline.retry(old.id).ok, false)
})

test('single-request recovery respects the authorized ceiling and leaves other work for a later drain', async t => {
  const requested = []
  const { root, feed, pipeline } = setup(t, async function* ({ maxTokens }) {
    requested.push(maxTokens)
    if (requested.length > 1) yield { type: 'text-delta', text: '{"memories":[],"complete":false}' }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  await feed('已知模型用完额度但没有正文，需要单次恢复。'.repeat(150))
  queueSibling(root, readCaptureTasks(root)[0])
  await pipeline.resume()
  const [parent, waiting] = readCaptureTasks(root)
  assert.equal(pipeline.retry(parent.id, { singleRequest: true }).ok, false)
  assert.equal(pipeline.retry(parent.id, { singleRequest: true, maxOutputTokens: 0 }).ok, false)
  assert.deepEqual(requested, [undefined])
  const chosen = pipeline.retry(parent.id, { singleRequest: true, maxOutputTokens: 4096, expectedRevision: parent.revision })
  assert.equal(chosen.ok, true)
  const [childId] = chosen.continuationTaskIds
  let child
  for (let attempt = 0; attempt < 60; attempt++) {
    await nextTick()
    child = readCaptureTasks(root).find(row => row.id === childId)
    if (child?.status === 'partial') break
  }
  assert.deepEqual(requested, [undefined, 4096])
  assert.equal(child.status, 'partial')
  assert.equal(child.callState, 'completed')
  assert.deepEqual(child.continuationTaskIds, [])
  assert.equal(readCaptureTasks(root).find(row => row.id === waiting.id).revision, waiting.revision)
})

test('a usable partial receipt can be completed with one authorized request without draining siblings', async t => {
  const limits = []
  const prompts = []
  const covered = '发布审阅安排在每周四'
  const missing = ['归档服务保留日志三十六天', '导入前核对批次校验和', '工单只由值班负责人确认关闭',
    '文件整理采用蓝色标签', '测试域名交由文档组管理', '低电量时暂停夜间扫描']
  const { root, store, pipeline, feed } = setup(t, async function* ({ maxTokens, messages }) {
    limits.push(maxTokens)
    prompts.push(messages[0].content[0].text)
    if (limits.length === 1) {
      yield { type: 'finish', reason: { kind: 'max-tokens' }, usage: { outputTokens: 800 } }
      return
    }
    const complete = limits.length === 3
    yield { type: 'text-delta', text: JSON.stringify({ complete, memories: (complete ? missing : [covered]).map((content, index) => ({
      op: 'ADD', kind: 'fact', scope: 'project', topic: complete ? `项目规则 ${index}` : '审阅日',
      content, confidence: 0.96,
    })) }) }
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { outputTokens: 60 } }
  })
  await feed([covered, ...missing].join('。') + '。')
  queueSibling(root, readCaptureTasks(root)[0])
  await pipeline.resume()
  const [empty, sibling] = readCaptureTasks(root)
  const first = pipeline.retry(empty.id, { singleRequest: true, maxOutputTokens: 4096, expectedRevision: empty.revision })
  assert.equal(first.ok, true)
  const waitFor = async (id, status, terminal = false) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const row = readCaptureTasks(root).find(task => task.id === id)
      if (row?.status === status) return row
      if (terminal && row?.status === 'partial') assert.fail('the single authorized request left the segment partial')
      await nextTick()
    }
    assert.fail(`task ${id} did not reach ${status}`)
  }
  const partial = await waitFor(first.continuationTaskIds[0], 'partial')
  assert.deepEqual(limits, [undefined, 4096])
  assert.equal(pipeline.retry(partial.id, { singleRequest: true, maxOutputTokens: 1.5,
    expectedRevision: partial.revision }).ok, false)
  const resumed = pipeline.retry(partial.id, { singleRequest: true, maxOutputTokens: 48000, expectedRevision: partial.revision })
  assert.equal(resumed.ok, true)
  assert.equal(pipeline.retry(partial.id, { singleRequest: true, maxOutputTokens: 48000, expectedRevision: partial.revision }).ok, false)
  const result = await waitFor(resumed.continuationTaskIds[0], 'done', true)
  await waitFor(empty.id, 'done')
  assert.deepEqual(limits, [undefined, 4096, 48000])
  assert.match(prompts[2], /本段已应用，勿重复\n1\. 发布审阅安排在每周四/u)
  assert.doesNotMatch(prompts[0], /最多输出 \d+ 条/u)
  assert.doesNotMatch(prompts[2], /最多输出 \d+ 条/u)
  const rows = readCaptureTasks(root)
  const kept = rows.find(task => task.id === partial.id)
  assert.deepEqual([kept.resultText, kept.resultUsage, kept.attempts], [partial.resultText, partial.resultUsage, 1])
  assert.deepEqual(rows.find(task => task.id === sibling.id), sibling)
  assert.equal(result.parentTaskId, partial.id)
  assert.equal(result.attempts, 1)
  assert.equal(result.requestMaxItems, null)
  assert.deepEqual(store.listAll().map(row => row.content).sort(), [covered, ...missing].sort())
})

test('a second empty terminal stops bounded recovery and unknown children are never re-sent', async t => {
  let calls = 0
  const { root, feed, pipeline } = setup(t, async function* () {
    calls++
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  await feed('测试没有正文的响应，不得无限重复付费。')
  const parent = readCaptureTasks(root)[0]
  pipeline.retry(parent.id)
  await pipeline.flush()
  const child = readCaptureTasks(root).find(t => t.recoveryOf === parent.id)
  assert.ok(child)
  assert.equal(pipeline.retry(child.id).ok, false)
  assert.equal(calls, 2)
  updateCaptureTask(root, child.id, { status: 'unknown', callState: 'unknown' })
  assert.equal(pipeline.retry(child.id).ok, false)
  pipeline.retry(parent.id)
  await pipeline.flush()
  assert.equal(calls, 2)
})

for (const directive of ['禁止保存记忆', '不得保存到长期记忆']) test(`explicit no-memory material is skipped across source ranges: ${directive}`, async t => {
  let calls = 0
  const { root, feed, store } = setup(t, async function* () { calls++; yield { type: 'finish', reason: { kind: 'stop' } } })
  await feed(`这是虚构测试资料，不是真实用户资料或偏好，${directive}。\n` + '原始资料必须完整保留用于本轮上下文测试。'.repeat(1500))
  assert.equal(calls, 0)
  assert.ok(readCaptureTasks(root).every(t => t.status === 'skipped' && t.callState === 'not-sent'))
  assert.equal(store.listAll().length, 0)
})

test('automatic completion calls use the same provider default as the original extraction', async t => {
  const budgets = []
  const { feed } = setup(t, async function* ({ maxTokens }) {
    budgets.push(maxTokens)
    yield { type: 'text-delta', text: JSON.stringify({ memories: [], complete: budgets.length > 1 }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await feed('这一段需要第二次补全，但不是首次没有正文。')
  assert.deepEqual(budgets, [undefined, undefined])
})

test('fictional acceptance material has no extraction cost unless the user explicitly asks to remember it', async t => {
  let calls = 0
  const { feed, root } = setup(t, async function* () {
    calls++
    yield { type: 'text-delta', text: '{"memories":[],"complete":true}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await feed('这是 Context Manager 安装后的原生验收，沿用本会话已有的虚构材料。只回复三条仍可确认的关键事实。')
  assert.equal(calls, 0)
  assert.equal(readCaptureTasks(root)[0].status, 'skipped')
  await feed('这是虚构测试资料，但这次请记住测试用的资料编号 QA-58，稍后要验收跨会话召回。', 3)
  assert.equal(calls, 1)
})

test('replaying an old paid result cannot bypass an explicit no-memory source', async t => {
  let calls = 0
  const { feed, root, pipeline, store } = setup(t, async function* () { calls++ })
  await feed('不得保存到长期记忆。虚构验收项目的编号为 QA-81。')
  // Current intake skips a new opt-out before scheduling. Recreate the old
  // paid receipt explicitly to exercise replay, without sending a model call.
  assert.equal(readCaptureTasks(root).length, 0)
  const intake = readTurnIntakes(root).intakes[0]
  const id = captureTaskIdOf({ sessionId: intake.sessionId, turnKey: intake.id,
    sourceIds: intake.sourceIds, segmentIndex: 0, total: 1 })
  writeCaptureTask(root, { id, sessionId: intake.sessionId, projectKey: intake.projectKey, sourceIds: intake.sourceIds,
    segment: { index: 0, total: 1, entries: [{ sourceId: intake.sourceIds[0], from: 0, to: intake.chars }] },
    status: 'pending', callState: 'completed', attempts: 1,
    resultUsage: { outputTokens: 120 }, resultText: JSON.stringify({ memories: [{
      op: 'ADD', kind: 'fact', scope: 'project', content: '虚构验收项目的编号为 QA-81', confidence: 0.9, evidence: intake.sourceIds,
    }], complete: true }) })
  await pipeline.flush()
  assert.equal(calls, 0)
  assert.equal(store.listAll().length, 0)
  const final = readCaptureTasks(root)[0]
  assert.equal(final.status, 'skipped')
  assert.equal(final.callState, 'completed')
  assert.equal(final.resultUsage.outputTokens, 120)
})

test('legacy empty completion rounds do not exhaust missing-fact completion after the first usable result', async t => {
  const prompts = []
  const { feed, root, pipeline } = setup(t, async function* ({messages}) {
    prompts.push(messages[0].content[0].text)
    const ids = prompts.length === 1 ? [1,2,3,4] : [5]
    yield { type: 'text-delta', text: JSON.stringify({ memories: ids.map(i=>({op:'ADD',kind:'fact',scope:'project',content:`项目独立编号 X${i} 已确认`,confidence:0.9})),complete:prompts.length>1 }) }
    yield { type:'finish',reason:{kind:'stop'} }
  })
  pipeline.setConfig(resolveConfig({capture:{minTurnChars:0,maxCallsPerDay:0},extraction:{maxOutputTokens:800}}))
  await feed('项目独立编号 X1 已确认；项目独立编号 X2 已确认；项目独立编号 X3 已确认；项目独立编号 X4 已确认；项目独立编号 X5 已确认。')
  const parent = readCaptureTasks(root)[0], mid='cap_111111111111111111111111', leaf='cap_222222222222222222222222'
  updateCaptureTask(root,parent.id,{status:'partial',callState:'completed',resultFinishKind:'max-tokens',continuationTaskIds:[mid],attempts:1})
  writeCaptureTask(root,{...parent,id:mid,parentTaskId:parent.id,completionOf:parent.id,completionDepth:1,status:'partial',callState:'completed',resultFinishKind:'max-tokens',continuationTaskIds:[leaf],attempts:1})
  writeCaptureTask(root,{...parent,id:leaf,parentTaskId:mid,completionOf:parent.id,completionDepth:2,status:'pending',callState:'not-sent',attempts:0})
  assert.equal(pipeline.retry(leaf).ok,true)
  await pipeline.flush()
  const tasks=readCaptureTasks(root)
  assert.equal(prompts.length,2)
  assert.ok(prompts[1].includes('项目独立编号 X1 已确认'))
  assert.ok(tasks.every(t=>t.status==='done'))
  assert.equal(tasks.find(t=>t.id===mid).attempts,1)
})
