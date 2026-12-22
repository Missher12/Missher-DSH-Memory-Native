import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { CapturePipeline } from '../host/capture.js'
import { resolveConfig } from '../host/config.js'
import { estimateTokens } from '../host/recall.js'
import { MemoryIndex } from '../host/search.js'
import { MemoryStore } from '../host/store.js'
import { buildRecallSelectionPrompt, contextualRecallQuote, parseRecallSelectionResponse, planRecallSelectionBatches,
  recallSelectionSlotDigest, recoverRecallSelectionRefs } from '../host/recall-selection.js'
import { readRecallSelection, recallSelectionId, scrubRecallSelectionReceipts, writeRecallSelection } from '../host/recall-journal.js'

const CWD = '/tmp/recall-selection-project'

test('selected bare values retain their source object and qualifiers', () => {
  const source = '仅在 beta 环境使用 Node 22 以上，不得用于 production。'
  assert.equal(contextualRecallQuote(source, '22'), source)
  assert.equal(contextualRecallQuote(source, '24'), null)
  const sentence = '青岩数据库使用 MariaDB 11.4.7。'
  assert.equal(contextualRecallQuote('无关段落。'.repeat(150) + sentence, '11.4.7'), sentence)
  assert.equal(contextualRecallQuote('甲'.repeat(800) + '11.4.7', '11.4.7'), null)
})

test('a ranked note excerpt displaces the start of the note in the selection prompt', () => {
  const excerpt = 'Supplier substitution needs written authorization from finance.'
  const prior = 'An obsolete procedure required verbal approval.'
  const body = [prior, 'Packing information. '.repeat(90), excerpt].join('\n')
  const plan = buildRecallSelectionPrompt({
    query: 'How should we get sign-off when replacing a vendor?',
    slots: [{ query: 'How should we get sign-off when replacing a vendor?' }],
    candidates: [{ id: 'note:handbook.md', revision: 1, kind: 'knowledge',
      scope: 'project', projectKey: 'recall-project', status: 'active',
      content: body, noteQuote: body, recallContent: excerpt }],
  })
  assert.equal(plan.candidates[0].content, excerpt)
  assert.ok(plan.prompt.includes(excerpt))
  assert.ok(!plan.prompt.includes(prior))
})

test('a selected English sentence keeps its period when locating it in a long note', () => {
  const quote = 'Supplier substitution requires written authorization before procurement switches the provider.'
  const body = 'Archived storage instructions.\n'.repeat(35) + quote + '\nOther details belong in the appendix.'
  assert.equal(contextualRecallQuote(body, quote), quote)
  assert.equal(contextualRecallQuote(body, 'written authorization'), quote)
})

test('a provider can echo the exact excerpt from its assigned candidate slot', () => {
  const slots = ['How did past approval work?', 'What approval is needed now?']
  const past = { id: 'note:past.md', revision: 1, slots: [0], content: 'Approval needed a written statement from Finance.' }
  const present = { id: 'note:current.md', revision: 1, slots: [1], content: 'Approval requires the director to sign the form.' }
  const parse = selections => parseRecallSelectionResponse(JSON.stringify({ selections }), slots, [past, present]).selections
  assert.deepEqual(parse([{ ...past, slot: 0 }, { ...present, slot: 1 }]), [
    { slot: 0, id: past.id, revision: 1, quote: past.content },
    { slot: 1, id: present.id, revision: 1, quote: present.content },
  ])
  assert.deepEqual(parse([
    { ...past, slot: 1 }, { ...past, slot: 0, content: 'a written statement' },
    { ...present, slot: 1, quote: null }, { ...present, slot: 1, revision: 2 },
    { ...present, slot: 1, content: 'Approval was already granted by the director.' },
  ]), [])
})

function setup(t, stream, maxInputTokens = 1000, contextWindow = undefined) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-recall-selection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let calls = 0
  const prompts = []
  const usage = []
  const llm = {
    async resolveModelInfo() { return { context: contextWindow === undefined ? undefined : { contextWindow } } },
    async *stream(options) {
      calls += 1
      prompts.push(options.messages[0].content[0].text)
      yield* stream(options)
    },
  }
  const create = () => new CapturePipeline({
    store: new MemoryStore({ root }).open(), index: new MemoryIndex(),
    config: resolveConfig({ capture: { enabled: false, maxCallsPerDay: 50 }, extraction: { maxInputTokens, maxOutputTokens: 800 } }),
    ctx: { get: key => key === 'llm' ? llm : undefined },
    onUsage: entry => usage.push(entry),
  })
  return { root, create, calls: () => calls, prompts, usage, llm }
}

function request(overrides = {}) {
  return {
    session: { id: 'session-1', header: { cwd: CWD }, requestHeader: () => ({ config: { provider: 'host-provider', model: 'host-model' } }) },
    modelSelection: { provider: 'live-provider', model: 'live-model', reasoningEffort: 'low' },
    turnKey: 'message-1',
    query: '关系型持久层最终选用了哪款产品？',
    slots: [{ query: '关系型持久层选用的数据库产品是什么？' }],
    candidates: [{ id: 'mem-db', revision: 3, kind: 'fact', scope: 'project', projectKey: 'recall-project',
      status: 'active', content: '项目采用 PostgreSQL 16.3 作为数据库。', observedAt: 100 }],
    ...overrides,
  }
}

function manySlotRequest(count, extraCharacters = 0) {
  const slots = Array.from({ length: count }, (_, index) => ({ query: '核对交接记录 #' + index + ' 的确认编号。' }))
  const candidates = slots.map(({ query }, index) => {
    const record = { ...request().candidates[0], id: 'mem-multislot-' + index,
      content: '确认编号为 CONF-' + index + '。' + '作为待核查的原文资料。'.repeat(extraCharacters) }
    return { record, matchesByQuery: new Map([[query, { record, score: 1 }]]) }
  })
  return request({ slots, candidates })
}

function replyForAllSentSlots(options) {
  const prompt = options.messages[0].content[0].text
  const data = JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2))
  const selections = data.slots.map(({ slot, query }) => {
    const original = Number(/#(\d+)/u.exec(query)[1])
    const { id, revision } = data.candidates.find(row => row.id === 'mem-multislot-' + original)
    return { slot, id, revision, quote: '确认编号为 CONF-' + original + '。' }
  })
  return { prompt, data, selections }
}

test('property: every request that fits verifies 17, 46 and 67 slots in one charged call', async t => {
  const env = setup(t, async function* (options) {
    assert.equal(Object.hasOwn(options,'maxTokens'), false)
    yield { type: 'text-delta', text: JSON.stringify({ selections: replyForAllSentSlots(options).selections }) }
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 7000, outputTokens: 19000 } }
  }, 28000)
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  for (const count of [17, 46, 67]) {
    const input = { ...manySlotRequest(count), turnKey: 'wide-' + count }
    const before = env.calls()
    const result = await pipeline.selectRecall(input)
    assert.equal(result.state, 'completed')
    assert.equal(result.selectionRefs.length, count)
    assert.equal(result.selectionRefs.at(-1).slot, count - 1)
    assert.equal(result.usage.outputTokens, 19000)
    assert.equal(env.calls(), before + 1)
  }
})

test('property: a narrow input window processes each bound slot once and reopens all prompt receipts', async t => {
  const offered = []
  const limit = 1500
  const env = setup(t, async function* (options) {
    const { prompt, data, selections } = replyForAllSentSlots(options)
    assert.ok(estimateTokens(prompt) <= limit)
    offered.push(...data.slots.map(row => row.query))
    yield { type: 'text-delta', text: JSON.stringify({ selections }) }
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 130, outputTokens: 31 } }
  }, 16000, 2000)
  const [first, competing] = [env.create(), env.create()]
  t.after(() => { first.dispose(); competing.dispose() })
  const input = { ...manySlotRequest(35, 22), turnKey: 'narrow-window' }
  const replies = await Promise.all([first.selectRecall(input), competing.selectRecall(input)])
  const completed = replies.find(result => !result.reused)
  assert.equal(completed.state, 'completed')
  assert.ok(completed.batches.length > 1)
  assert.deepEqual(offered, input.slots.map(slot => slot.query))
  assert.equal(completed.batches.flatMap(batch => batch.selectionRefs).length, 35)
  assert.equal(completed.usage.outputTokens, 31 * completed.batches.length)
  const total = env.calls()
  const restarted = env.create()
  t.after(() => restarted.dispose())
  assert.deepEqual((await restarted.selectRecall(input)).batches, completed.batches)
  assert.equal(env.calls(), total)
  assert.equal(restarted.status().budget.used, total)
})

test('uncertain batches and cancellation keep prior receipts without sending a charged batch twice', async t => {
  let enabled = true
  let sequence = 0
  const env = setup(t, async function* (options) {
    sequence++
    if (sequence === 2) throw new Error('fixture transport loss')
    const { selections } = replyForAllSentSlots(options)
    yield { type:'text-delta', text:JSON.stringify({selections}) }
    yield { type:'finish', reason:{kind:'stop'}, usage:{inputTokens:120,outputTokens:40} }
    if (sequence === 3) enabled = false
  }, 1500)
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  const input = { ...manySlotRequest(35, 22), turnKey:'partial-batch-run', canContinue: () => enabled }
  const first = await pipeline.selectRecall(input)
  assert.equal(first.state, 'partial')
  assert.deepEqual(first.batches.map(batch => batch.callState), ['completed', 'unknown', 'completed'])
  assert.ok(first.batchCount > first.batches.length)
  assert.equal(first.usage.outputTokens, 80)
  assert.match(first.reason, /仅包含已确认用量/u)
  assert.equal(env.calls(), 3)
  const recovered = env.create()
  t.after(() => recovered.dispose())
  enabled = true
  const receipt = await recovered.selectRecall(input)
  assert.equal(receipt.reused, true)
  assert.deepEqual(receipt.batches, first.batches)
  assert.equal(env.calls(), 3)
  assert.equal(recovered.status().budget.used, 3)
})

test('receipt storage splits a large selection without capping its total slots', () => {
  const slots = Array.from({ length: 1800 }, (_, index) => ({ query: 'Question ' + index + '?' }))
  const record = request().candidates[0]
  const candidates = [{ record, matchesByQuery: new Map(slots.map(slot => [slot.query, { record, score: 1 }])) }]
  const input = { ...request(), slots, candidates, maxInputTokens: 200000 }
  const unsplit = buildRecallSelectionPrompt(input)
  assert.ok(unsplit.promptTokens < input.maxInputTokens)
  assert.equal(unsplit.slots.length, slots.length)
  const planned = planRecallSelectionBatches(input)
  assert.ok(planned.batches.length > 1)
  assert.deepEqual(planned.batches.flatMap(batch => batch.built.slots), slots.map(slot => slot.query))
  assert.deepEqual(planned.deferredSlots, [])
})

test('a legacy single-request receipt still owns its turn after the new planner sees more slots', async t => {
  const env = setup(t, async function* () { assert.fail('Legacy turn must not send another request') })
  const input = manySlotRequest(46)
  const id = recallSelectionId(input.session.id, input.turnKey)
  const legacy = { id, state: 'completed', callState: 'completed', route: input.modelSelection,
    slotDigest: recallSelectionSlotDigest(input.slots.slice(0, 16), { legacy: true }), usage: { outputTokens: 124 },
    budgetReservation: { day: '2026-01-01', calls: 1, state: 'settled' }, selectionRefs: [] }
  writeRecallSelection(env.root, legacy)
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  assert.deepEqual(await pipeline.selectRecall(input), { ...legacy, reused: true })
  assert.equal(env.calls(), 0)
})

test('supplemental selection uses its configured input capacity and keeps the last eligible prompt candidate', async t => {
  const candidates = Array.from({ length: 17 }, (_, index) => ({
    id: 'mem-fill-' + index, revision: 1, kind: 'fact', scope: 'project', projectKey: 'recall-project',
    status: 'active', content: '对照候选' + index + '。' + '资料按交接规范归档核对。'.repeat(26),
  }))
  const last = candidates.at(-1)
  const quote = '扩容量验收标识是 A11-RECALL。'
  last.content += quote
  const env = setup(t, async function* () {
    yield { type: 'text-delta',
      text: JSON.stringify({ selections: [{ slot: 0, id: last.id, revision: last.revision, quote }], missing: [] }) }
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 6500, outputTokens: 70 } }
  }, 8000)
  const input = request({ candidates, turnKey: 'input-budget-capacity' })
  const result = await env.create().selectRecall(input)
  assert.equal(result.state, 'completed')
  assert.ok(result.promptTokens > 4096 && result.promptTokens <= 8000)
  assert.ok(env.prompts[0].includes(quote))
  assert.equal(result.selectionRefs[0].id, last.id)
  assert.equal((await env.create().selectRecall(input)).reused, true)
  assert.equal(env.calls(), 1)
})

test('property: incremental prompt packing matches full serialization at each candidate boundary', () => {
  const shapes = ['交接“甲”\n例行问答', 'quoted "field", path \\tmp', '🚦㐂日本語 📚 𠮷', '说明\t第一行\n第二行', 'ASCII \\u123a']
  const candidates = Array.from({ length: 14 }, (_, index) => ({
    id: 'mem-cost-' + index, revision: 1, kind: 'fact', status: 'active', scope: 'project', projectKey: 'recall-project',
    content: (index + ' ' + shapes[index % shapes.length] + '。').repeat(index + 1),
  }))
  const input = { query: '替换候选的审批要求有哪些 \u{20000}？', slots: [{ query: 'Who reviews it?' }, { query: '审批要求是什么？' }], candidates }
  const all = buildRecallSelectionPrompt({ ...input, maxInputTokens: 200000 })
  const separator = all.prompt.indexOf('\n\n')
  const prefix = all.prompt.slice(0, separator + 2)
  const data = JSON.parse(all.prompt.slice(separator + 2))
  const render = rows => prefix + JSON.stringify({ ...data, candidates: rows })
  const limits = new Set([1, 1000, ...data.candidates.flatMap((_, index) => {
    const n = estimateTokens(render(data.candidates.slice(0, index + 1)))
    return [n - 1, n, n + 1]
  })])
  for (const maxInputTokens of limits) {
    const kept = []
    for (const record of data.candidates) {
      if (estimateTokens(render([...kept, record])) <= maxInputTokens) kept.push(record)
    }
    const built = buildRecallSelectionPrompt({ ...input, maxInputTokens })
    assert.deepEqual(built.candidates, kept)
    assert.equal(built.prompt, render(kept))
    assert.equal(built.promptTokens, estimateTokens(built.prompt))
  }
})

test('a long recall selection uses the current model without a plugin output ceiling and persists only its references', async t => {
  const response = '```json\n{"selections":' + ' '.repeat(21_000) +
    JSON.stringify([{ slot: 0, id: 'mem-db', revision: 3, quote: 'PostgreSQL 16.3' }]) + '}\n```'
  const env = setup(t, async function* (options) {
    assert.equal(options.provider, 'live-provider')
    assert.equal(options.model, 'live-model')
    assert.equal(options.reasoningEffort, 'low')
    assert.equal(Object.hasOwn(options, 'maxTokens'), false)
    for (let offset = 0; offset < response.length; offset += 4111) {
      yield { type: 'text-delta', text: response.slice(offset, offset + 4111) }
    }
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 212, outputTokens: 9051, totalTokens: 9263 } }
  })
  const pipeline = env.create()
  const first = await pipeline.selectRecall(request())
  assert.equal(first.state, 'completed')
  assert.equal(first.callState, 'completed')
  assert.equal(first.usage.totalTokens, 9263)
  assert.equal(first.budgetReservation.state, 'settled')
  assert.equal(first.budgetReservation.actualTokens, 9263)
  assert.equal(first.budgetReservation.outputTokens, undefined)
  assert.equal(first.budgetReservation.totalTokens, undefined)
  assert.equal(env.usage.length, 1)
  assert.deepEqual(env.usage[0].usage, { inputTokens: 212, outputTokens: 9051, totalTokens: 9263 })
  assert.equal(env.calls(), 1)
  assert.match(env.prompts[0], /PostgreSQL 16\.3/u)
  const selectionDir = join(env.root, 'recall', 'selection')
  const files = readdirSync(selectionDir)
  assert.equal(files.length, 1)
  assert.equal(statSync(join(selectionDir, files[0])).mode & 0o777, 0o600)
  const content = readFileSync(join(selectionDir, files[0]), 'utf8')
  assert.ok(!content.includes('PostgreSQL') && !content.includes(request().slots[0].query), content)
  assert.deepEqual(JSON.parse(content).selectionRefs, first.selectionRefs)

  const repeated = await pipeline.selectRecall(request())
  assert.deepEqual(repeated.selectionRefs, first.selectionRefs)
  assert.equal(repeated.usage.totalTokens, 9263)
  assert.equal(env.calls(), 1)
  assert.equal(env.usage.length, 1)
  pipeline.dispose()
  const restarted = env.create()
  const recovered = await restarted.selectRecall(request())
  assert.deepEqual(recovered.selectionRefs, first.selectionRefs)
  const { slots, candidates } = request()
  assert.deepEqual(recoverRecallSelectionRefs(recovered.selectionRefs, slots, [{ record: candidates[0] }]),
    [{ slot: 0, id: 'mem-db', revision: 3, quote: 'PostgreSQL 16.3' }])
  assert.deepEqual(recoverRecallSelectionRefs(recovered.selectionRefs, slots,
    [{ record: { ...candidates[0], content: '项目采用 PostgreSQL 17.3 作为数据库。' } }]), [])
  assert.deepEqual(recoverRecallSelectionRefs(recovered.selectionRefs, slots,
    [{ record: { ...candidates[0], projectKey: 'another-project' } }]), [])
  assert.equal(env.calls(), 1)
  assert.equal(env.usage.length, 1)
  restarted.dispose()
})

test('property: a truncated selection retains only closed, verbatim evidence and replays it without another request', async t => {
  const quote = '启用 "深夜" 模式时保留 {检查点}。'
  const slots = [{ query: '深夜模式保留哪项？' }, { query: '哪个数据库版本？' }]
  const candidates = [{ ...request().candidates[0], id: 'mem-mode', content: quote }, request().candidates[0]]
  const verified = JSON.stringify({ slot: 0, id: 'mem-mode', revision: 3, quote })
  const wrong = JSON.stringify({ slot: 1, id: 'mem-db', revision: 3, quote: 'MySQL 9' })
  const tail = JSON.stringify({ slot: 1, id: 'mem-db', revision: 3, quote: 'PostgreSQL 16.3' })
  let response = ''
  const env = setup(t, async function* () {
    for (let offset = 0; offset < response.length; offset += 7) yield { type: 'text-delta', text: response.slice(offset, offset + 7) }
    yield { type: 'finish', reason: { kind: 'max-tokens' }, usage: { inputTokens: 120, outputTokens: 7000 } }
  })
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  for (const end of [1, Math.floor(tail.length / 2), tail.length - 1]) {
    response = '{"selections":[' + verified + ',' + wrong + ',' + tail.slice(0, end)
    const prompt = request({ turnKey: `cut-${end}`, slots, candidates })
    const receipt = await pipeline.selectRecall(prompt)
    assert.equal(receipt.state, 'partial')
    assert.equal(receipt.callState, 'completed')
    assert.equal(receipt.finishKind, 'max-tokens')
    assert.equal(receipt.budgetReservation.actualTokens, 7120)
    assert.deepEqual(recoverRecallSelectionRefs(receipt.selectionRefs, slots, candidates.map(record => ({ record }))),
      [{ slot: 0, id: 'mem-mode', revision: 3, quote }])
    const restored = env.create()
    try { assert.deepEqual((await restored.selectRecall(prompt)).selectionRefs, receipt.selectionRefs) }
    finally { restored.dispose() }
  }
  assert.equal(env.calls(), 3)
})

test('a finished selection distinguishes a valid empty result from a response without usable evidence', async t => {
  let output
  const env = setup(t, async function* () {
    if (output) yield { type: 'text-delta', text: output }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  for (const [turnKey, text, expected] of [
    ['empty-array', '{"selections":[],"missing":[0]}', 'completed'],
    ['reasoning-only', '', 'failed'],
    ['invalid', '模型没形成选择 JSON。', 'failed'],
    ['fabricated', '{"selections":[{"slot":0,"id":"mem-db","revision":3,"quote":"MySQL 9"}]}', 'failed'],
  ]) {
    output = text
    const receipt = await pipeline.selectRecall(request({ turnKey }))
    assert.equal(receipt.state, expected, turnKey)
    assert.equal(receipt.callState, 'completed', turnKey)
    assert.deepEqual(receipt.selectionRefs, [])
  }
})

test('recall route falls back to the session request header when the step has no selection', async t => {
  const env = setup(t, async function* (options) {
    assert.equal(options.provider, 'host-provider')
    assert.equal(options.model, 'host-model')
    yield { type: 'text-delta', text: '{"selections":[],"missing":[0]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const pipeline = env.create()
  const result = await pipeline.selectRecall(request({ modelSelection: null, turnKey: 'header-fallback' }))
  assert.equal(result.callState, 'completed')
  pipeline.dispose()
})

test('two pipelines sharing a root cannot both send a selection for one user message', async t => {
  const env = setup(t, async function* () {
    yield { type: 'text-delta', text: '{"selections":[]}' }
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 17, outputTokens: 4, totalTokens: 21 } }
  })
  const left = env.create(), right = env.create()
  t.after(() => { left.dispose(); right.dispose() })
  const results = await Promise.all([left.selectRecall(request()), right.selectRecall(request())])
  assert.equal(env.calls(), 1)
  assert.equal(results.filter(receipt => receipt.reused === true).length, 1)
  const settled = await right.selectRecall(request())
  assert.equal(settled.state, 'completed')
  assert.equal(settled.budgetReservation.actualTokens, 21)
  assert.equal(env.calls(), 1)
})

test('legacy receipt cleanup resumes safely after a write failure and keeps the original charge', async t => {
  const env = setup(t, async function* () { throw new Error('must not resend legacy request') })
  const id = recallSelectionId('session-1', 'message-1')
  const directory = join(env.root, 'recall', 'selection'), file = join(directory, id + '.json')
  mkdirSync(directory, { recursive: true })
  const ledger = { id, callState: 'completed', state: 'completed', usage: { totalTokens: 47 },
    budgetReservation: { day: '2023-11-14', calls: 1, state: 'settled', actualTokens: 47 } }
  const raw = JSON.stringify({ ...ledger, slotKeys: ['Legacy question fixture'], resultText: 'Legacy quote fixture' })
  writeFileSync(file, raw)
  const originalRename = fs.renameSync
  fs.renameSync = (from, to) => {
    if (to === file) throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' })
    return originalRename(from, to)
  }
  syncBuiltinESMExports()
  try { await assert.rejects(scrubRecallSelectionReceipts(env.root), { code: 'ENOSPC' }) }
  finally { fs.renameSync = originalRename; syncBuiltinESMExports() }
  assert.equal(readFileSync(file, 'utf8'), raw)
  assert.deepEqual(readdirSync(directory), [id + '.json'])
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  assert.deepEqual(await pipeline.selectRecall(request()), { ...ledger, reused: true })
  assert.equal(env.calls(), 0)
  await scrubRecallSelectionReceipts(env.root)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), ledger)
  assert.deepEqual(readRecallSelection(env.root, id), ledger)
  const before = statSync(file, { bigint: true })
  await scrubRecallSelectionReceipts(env.root)
  assert.equal(statSync(file, { bigint: true }).mtimeNs, before.mtimeNs)
  assert.equal(env.calls(), 0)
})

test('unknown selection receipt is never sent again for the same turn', async t => {
  const env = setup(t, async function* () { throw new Error('connection dropped after request') })
  const pipeline = env.create()
  const first = await pipeline.selectRecall(request())
  assert.equal(first.state, 'unknown')
  assert.equal(first.callState, 'unknown')
  assert.equal(env.calls(), 1)
  const repeated = await pipeline.selectRecall(request())
  assert.equal(repeated.state, 'unknown')
  assert.equal(env.calls(), 1)
  pipeline.dispose()
  const restarted = new CapturePipeline({
    store: new MemoryStore({ root: env.root }).open(), index: new MemoryIndex(),
    config: resolveConfig({ capture: { enabled: false, maxCallsPerDay: 1 }, extraction: { maxInputTokens: 1000, maxOutputTokens: 800 } }),
    ctx: { get: key => key === 'llm' ? env.llm : undefined },
  })
  assert.equal((await restarted.selectRecall(request())).reused, true)
  const another = await restarted.selectRecall(request({ turnKey: 'message-2' }))
  assert.equal(another.callState, 'unknown')
  assert.equal(env.calls(), 2)
  restarted.dispose()
})

test('recall selection keeps its usage after restart and continues past an old daily limit', async t => {
  const response = JSON.stringify({ selections: [{ slot: 0, id: 'mem-db', revision: 3, quote: 'PostgreSQL 16.3' }] })
  const env = setup(t, async function* () {
    yield { type: 'text-delta', text: response }
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 17, outputTokens: 4, totalTokens: 21 } }
  })
  const limited = () => new CapturePipeline({
    store: new MemoryStore({ root: env.root }).open(), index: new MemoryIndex(),
    config: resolveConfig({ capture: { enabled: false, maxCallsPerDay: 1 }, extraction: { maxInputTokens: 1000, maxOutputTokens: 800 } }),
    ctx: { get: key => key === 'llm' ? env.llm : undefined },
  })
  const firstPipeline = limited()
  const first = await firstPipeline.selectRecall(request())
  assert.equal(first.callState, 'completed')
  assert.equal(first.budgetReservation.calls, 1)
  assert.equal(env.calls(), 1)
  firstPipeline.dispose()

  const restarted = limited()
  const followUp = request({ turnKey: 'message-2' })
  const next = await restarted.selectRecall(followUp)
  assert.equal(next.callState, 'completed')
  assert.equal((await restarted.selectRecall(followUp)).reused, true)
  assert.equal(env.calls(), 2)
  assert.deepEqual(restarted.status().budget, { used: 2 })
  restarted.dispose()
})

test('an in-flight extraction and a recall in another turn each record one independent call', async t => {
  let extractionStarted
  const started = new Promise(resolve => { extractionStarted = resolve })
  let continueExtraction
  const blocked = new Promise(resolve => { continueExtraction = resolve })
  const env = setup(t, async function* (options) {
    const prompt = options.messages[0].content[0].text
    if (prompt.startsWith('你是记忆证据选择器')) {
      yield { type: 'text-delta', text: '{"selections":[],"missing":[0]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    extractionStarted()
    await blocked
    yield { type: 'text-delta', text: '{"memories":[]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const pipeline = new CapturePipeline({
    store: new MemoryStore({ root: env.root }).open(), index: new MemoryIndex(),
    config: resolveConfig({ capture: { enabled: true, minTurnChars: 0, maxCallsPerDay: 1 }, extraction: { maxInputTokens: 1000, maxOutputTokens: 800 } }),
    ctx: { get: key => key === 'llm' ? env.llm : undefined },
  })
  const session = {
    id: 'session-1', header: { cwd: CWD },
    requestHeader: () => ({ config: { provider: 'host-provider', model: 'host-model' } }),
  }
  pipeline.observe(session, { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '仓库每周一运行集成测试。' }] } })
  pipeline.observe(session, { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的。' }] } } })
  pipeline.observe(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const flushing = pipeline.flush()
  await started
  try {
    assert.equal(env.calls(), 1)
    const lookup = await pipeline.selectRecall(request({ turnKey: 'while-extraction' }))
    assert.equal(lookup.callState, 'completed')
    assert.equal(env.calls(), 2)
    assert.equal(pipeline.status().budget.used, 2)
  } finally {
    continueExtraction()
    await flushing
    pipeline.dispose()
  }
})

test('selection prompt is bounded and only exact candidate quotes survive validation', () => {
  const candidates = Array.from({ length: 20 }, (_, index) => ({
    id: `mem-${index}`, revision: 1, kind: 'fact', scope: 'project', projectKey: 'recall-project',
    status: 'active', content: `候选 ${index}：${'较长证据文本'.repeat(60)}`,
  }))
  const built = buildRecallSelectionPrompt({ query: '哪个产品？', slots: [{ query: '数据库产品是什么？' }], candidates, maxInputTokens: 1000 })
  assert.ok(built.candidates.length > 0 && built.candidates.length < candidates.length)
  assert.ok(built.promptTokens <= 1000)
  const selected = parseRecallSelectionResponse(JSON.stringify({ selections: [
    { slot: 0, id: 'mem-0', revision: 1, quote: '候选 0' },
    { slot: 0, id: 'not-in-prompt', revision: 1, quote: '可信内容' },
    { slot: 0, id: 'mem-0', revision: 1, quote: '模型补写的答案' },
  ] }), [{ query: '数据库产品是什么？' }], built.candidates).selections
  assert.deepEqual(selected, [{ slot: 0, id: 'mem-0', revision: 1, quote: '候选 0' }])
})

test('a pre-cancelled request does not reserve a call or invoke the provider', async t => {
  const env = setup(t, async function* () {
    throw new Error('provider should not be called')
  })
  const pipeline = env.create()
  const controller = new AbortController()
  controller.abort()
  const receipt = await pipeline.selectRecall(request({ signal: controller.signal }))
  assert.equal(receipt.callState, 'not-sent')
  assert.equal(env.calls(), 0)
  assert.equal(env.usage.length, 0)
  pipeline.dispose()
})

test('cancellation during provider streaming becomes unknown and keeps its shared reservation', async t => {
  let startCall
  const started = new Promise(resolve => { startCall = resolve })
  const env = setup(t, async function* (options) {
    startCall()
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    throw new Error('provider stream cancelled')
  })
  const pipeline = env.create()
  const controller = new AbortController()
  const pending = pipeline.selectRecall(request({ signal: controller.signal }))
  await started
  controller.abort()
  const receipt = await pending
  assert.equal(receipt.callState, 'unknown')
  assert.equal(receipt.budgetReservation.state, 'reserved')
  assert.equal(env.calls(), 1)
  assert.equal(env.usage.length, 1)
  pipeline.dispose()

  const restarted = new CapturePipeline({
    store: new MemoryStore({ root: env.root }).open(), index: new MemoryIndex(),
    config: resolveConfig({ capture: { enabled: false, maxCallsPerDay: 1 }, extraction: { maxInputTokens: 1000, maxOutputTokens: 800 } }),
    ctx: { get: key => key === 'llm' ? env.llm : undefined },
  })
  const restored = await restarted.selectRecall(request())
  assert.equal(restored.callState, 'unknown')
  assert.equal(restored.reused, true)
  assert.equal(restarted.status().budget.used, 1)
  assert.equal(env.calls(), 1)
  restarted.dispose()
})

function dotRequest(overrides = {}) {
  const query = '你能帮忙检查网页吗？'
  return request({ session: { id: 'dot-chat', header: { cwd: CWD, agentPreset: 'dot' } },
    query, slots: [{ query }], ...overrides })
}

test('Dot skips expired optional work before calling the provider', async t => {
  const env = setup(t, async function* () { throw new Error('expired lookup was sent') })
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  const result = await pipeline.selectRecall(dotRequest({ lookupStart: performance.now() - 3000 }))
  assert.equal(env.calls(), 0)
  assert.equal(result.callState, 'not-sent')
  assert.equal(result.reasonCode, 'selection-timeout')
  assert.equal(env.usage.length, 0)
})

test('Dot deadlines retain an unknown receipt and never resend it, even across restart', { timeout: 8000 }, async t => {
  const env = setup(t, async function* () { await new Promise(() => {}) })
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  const input = dotRequest()
  const result = await pipeline.selectRecall(input)
  assert.equal(result.callState, 'unknown')
  assert.equal(result.reasonCode, 'selection-timeout')
  assert.equal(result.budgetReservation.state, 'reserved')
  pipeline.dispose()
  const restarted = env.create()
  t.after(() => restarted.dispose())
  const reused = await restarted.selectRecall({ ...input, lookupStart: performance.now() - 3000 })
  assert.equal(reused.reasonCode, 'selection-timeout')
  assert.equal(reused.reused, true)
  assert.equal(env.calls(), 1)
})

test('Dot changes effort only for optional conversation, never the original route or full lookups', async t => {
  const options = []
  const env = setup(t, async function* (request) {
    options.push(request)
    yield { type: 'text-delta', text: '{"selections":[],"complete":true}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  let resolutions = 0
  env.llm.resolveModelInfo = async () => {
    resolutions++
    return { reasoning: { efforts: [{ id: 'high' }, { id: 'minimal' }] } }
  }
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  const modelSelection = Object.freeze({ provider: 'host', model: 'chosen', reasoningEffort: 'high' })
  const chat = dotRequest({ modelSelection })
  for (const [index, change] of [
    {}, { session: request().session }, { query: '你还记得上次的网页吗？' }, { query: 'Can you recall my browser history?' },
    ...[{ requiresRelationTrace: true }, { quantity: {} }, { stateField: 'name' }, { personalQuestion: {} },
      { timeIntent: { kind: 'as-of' } }, { query: '之前的设置' }].map(slot => ({ slots: [{ query: chat.query, ...slot }] })),
  ].entries()) {
    const result = await pipeline.selectRecall({ ...chat, ...change, turnKey: 'turn-' + index })
    assert.equal(result.callState, 'completed')
    assert.equal(options[index].provider, modelSelection.provider)
    assert.equal(options[index].model, modelSelection.model)
    assert.equal(options[index].reasoningEffort, index === 0 ? 'minimal' : 'high')
    assert.equal(options[index].maxTokens, index === 0 ? 896 : undefined)
    assert.equal(resolutions, index + 1)
  }
})

test('Dot distinguishes user cancellation from a lookup timeout before and after send', { timeout: 8000 }, async t => {
  const controller = new AbortController()
  let aborted
  const env = setup(t, async function* (options) {
    controller.abort()
    aborted = options.signal.aborted
    await new Promise(() => {})
  })
  const pipeline = env.create()
  t.after(() => pipeline.dispose())
  const prior = await pipeline.selectRecall(dotRequest({ signal: AbortSignal.abort(), turnKey: 'prior' }))
  assert.equal(prior.callState, 'not-sent')
  assert.equal(prior.reasonCode, 'cancelled')
  assert.equal(env.calls(), 0)
  const input = dotRequest({ signal: controller.signal })
  const receipt = await pipeline.selectRecall(input)
  assert.equal(aborted, true)
  assert.equal(receipt.reasonCode, 'interrupted')
  assert.equal(receipt.callState, 'unknown')
  assert.equal((await pipeline.selectRecall(input)).reused, true)
  assert.equal(env.calls(), 1)
})
