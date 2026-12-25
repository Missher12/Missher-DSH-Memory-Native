import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CapturePipeline, segmentSources } from '../host/capture.js'
import { automaticBudget, dayKey, MIN_CONTINUATION_CHARS, requestOutputCapacity, splitRanges } from '../host/capture-budget.js'
import { CAPTURE_DIR, captureResultUnconfirmed, readCaptureTasks, recoverCaptureTasks, saveSource, TASKS_FILE, TURNS_FILE } from '../host/capture-journal.js'
import { resolveConfig } from '../host/config.js'

const nextDayStart = ms => new Date(ms).setHours(24, 0, 0, 0)
const taskId = n => `cap_${n.toString(16).padStart(24, '0')}`
const turnId = n => `turn_${n.toString(16).padStart(24, '0')}`
const encode = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const NOW = 1_800_000_000_000

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-capture-properties-'))
  fs.mkdirSync(join(root, CAPTURE_DIR))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, tasks: join(root, CAPTURE_DIR, TASKS_FILE), turns: join(root, CAPTURE_DIR, TURNS_FILE) }
}

test('property: continuation ranges partition precisely the evidence spans', () => {
  let seed = 0x8188563a
  const next = bound => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % bound
  }
  for (let sample = 0; sample < 768; sample++) {
    const entries = Array.from({ length: next(8) }, (_, index) => {
      const from = next(700)
      return { sourceId: `source-${index}`, from, to: from + 1 + next(3500) }
    })
    const length = spans => spans.reduce((total, span) => total + span.to - span.from, 0)
    const before = structuredClone(entries)
    const result = splitRanges(entries)
    const total = length(entries)
    assert.deepEqual(entries, before)
    if (total < 2 * MIN_CONTINUATION_CHARS) { assert.equal(result, null); continue }
    const [left, right] = result
    assert.equal(length(left), Math.floor(total / 2))
    assert.equal(length(right), Math.ceil(total / 2))
    const joined = []
    for (const span of [...left, ...right]) {
      assert.ok(span.to > span.from)
      const previous = joined.at(-1)
      if (previous?.sourceId === span.sourceId) {
        assert.equal(previous.to, span.from)
        previous.to = span.to
      } else joined.push({ ...span })
    }
    assert.deepEqual(joined, before)
  }
})

test('property: initial and continuation segments keep emoji and combining characters intact', t => {
  const { root } = fixture(t)
  const characters = ['😀', '👩‍👩‍👧‍👦', '🇨🇳', 'e\u0301', '\r\n']
  const boundariesOf = text => new Set([text.length, ...Array.from(new Intl.Segmenter().segment(text), part => part.index)])
  const check = (entries, source) => {
    const boundaries = boundariesOf(source.text)
    let from = 0
    for (const entry of entries) {
      assert.equal(entry.from, from)
      assert.ok(boundaries.has(entry.from) && boundaries.has(entry.to), `${entry.from}–${entry.to} cuts a grapheme`)
      assert.ok(source.text.slice(entry.from, entry.to).isWellFormed())
      from = entry.to
    }
    assert.equal(from, source.text.length)
  }
  for (const [index, character] of characters.entries()) {
    for (let cut = 1; cut < character.length; cut++) {
      const initial = '甲'.repeat(936 - cut) + character + '乙'.repeat(1536)
      const source = saveSource(root, { sessionId: 's', messageId: `${index}:${cut}`, role: 'user', text: initial })
      check(segmentSources(root, [{ sourceId: source.id }], 1000).flat(), { text: initial })

      const text = '甲'.repeat(1400 - cut) + character + '乙'.repeat(1400 - character.length + cut)
      const entry = { sourceId: source.id, from: 0, to: text.length }
      const children = splitRanges([entry], () => text)
      check(children.flat(), { text })
      assert.ok(children.every(entries => entries.reduce((sum, span) => sum + span.to - span.from, 0) >= MIN_CONTINUATION_CHARS))
    }
  }
  const exact = '甲'.repeat(1199) + '😀' + '乙'.repeat(1199)
  assert.equal(splitRanges([{ from: 0, to: exact.length }], () => exact), null, 'no safe cut leaves 1,200 units on both sides')
})

test('finite model: a capped failure never blocks uncapped work, and only real receipts clear a stalled policy', () => {
  const route = { provider: 'qa', model: 'one', reasoningEffort: 'off' }
  const group = { sessionId: 's', projectKey: 'p', turnKey: 'same-turn' }
  const foreignRoutes = [{ ...route, provider: 'other' }, { ...route, model: 'two' }, { ...route, reasoningEffort: 'high' }]
  const usable = '{"memories":[],"complete":true}'
  const newerReceipts = [
    null,
    { callState: 'unknown', resultText: usable },
    { callState: 'requested' },
    { callState: 'completed' },
    { callState: 'completed', resultText: 'unfinished prose' },
    { callState: 'completed', resultText: usable },
  ]
  let checked = 0
  for (const other of foreignRoutes) for (const finish of ['stop', 'length', 'max-tokens', 'error']) {
    for (const body of ['', usable]) for (const completed of [false, true]) {
      for (const newer of newerReceipts) for (const explicitCap of [undefined, 799, 800, 801, 32001]) {
        for (const previousCap of [800, null]) for (const recovery of [false, true]) {
          const receipt = { ...group, route, status: 'partial', callState: completed ? 'completed' : 'unknown',
            resultFinishKind: finish, resultText: body, requestMaxTokens: previousCap, lastCallAt: 2 }
          const records = [
            { route, status: 'done', resultFinishKind: 'stop', requestMaxTokens: 600, lastCallAt: 1 },
            receipt,
            { route: other, status: 'done', resultFinishKind: 'stop', requestMaxTokens: 32000, lastCallAt: 4 },
          ]
          if (newer) records.push({ route, resultFinishKind: 'stop', requestMaxTokens: 700, lastCallAt: 3, ...newer })
          const empty = completed && body === '' && (finish === 'length' || finish === 'max-tokens')
          const reopened = newer?.callState === 'completed' && newer.resultText === usable
          const samePolicy = previousCap === null ? explicitCap === undefined && !recovery : explicitCap <= previousCap
          const capacity = requestOutputCapacity(records)
          for (const scope of [group, { ...group, turnKey: 'other-turn' }, { ...group, projectKey: 'foreign' }]) {
            const expected = { maxTokens: explicitCap, blocked: scope === group && !reopened && empty && samePolicy }
            assert.deepEqual(capacity({ ...scope, route, outputTokenLimit: explicitCap,
              ...(recovery ? { manual: true, recoveryOf: 'prior-attempt' } : {}) }), expected)
            checked++
          }
        }
      }
    }
  }
  assert.equal(checked, 17280)
})

test('descendants inherit an original turn only through same-session project ancestry', () => {
  const route = { provider: 'qa', model: 'one' }
  const root = { id: 'root', sessionId: 's', projectKey: 'p', turnKey: 'first', route }
  const empty = { ...root, requestMaxTokens: null, lastCallAt: 1, callState: 'completed', resultFinishKind: 'length' }
  const child = { ...root, id: 'child', parentTaskId: root.id, turnKey: 'child-turn' }
  const next = { ...child, id: 'next', parentTaskId: child.id, turnKey: 'next-turn' }
  const capacity = requestOutputCapacity([empty, child])
  assert.equal(capacity(next).blocked, true)
  assert.equal(capacity({ ...next, sessionId: 'another' }).blocked, false)
  assert.equal(capacity({ ...next, projectKey: 'another' }).blocked, false)
  assert.equal(capacity({ ...next, parentTaskId: 'missing' }).blocked, false)
})

test('finite model: restart preserves uncertain receipt and budget without turning them into automatic calls', t => {
  const { root, tasks } = fixture(t)
  const states = ['requested', 'unknown', 'completed', 'not-sent', undefined]
  const rows = states.flatMap((callState, index) => [false, true].map((hasBody, offset) => ({
    id: taskId(2 * index + offset), revision: 3, status: 'running', callState,
    resultText: hasBody ? '{"memories":[],"complete":true}' : undefined,
    attempts: 1, lastCallAt: NOW, automaticCallAt: NOW, automaticCallDay: dayKey(NOW), automaticCalls: 1,
    budgetReservation: { state: 'reserved', day: dayKey(NOW), at: NOW, calls: 1, calendar: 'local' },
  })))
  fs.writeFileSync(tasks, encode(rows))
  assert.equal(recoverCaptureTasks(root), rows.length)
  const actual = new Map(readCaptureTasks(root).map(row => [row.id, row]))
  for (const row of rows) {
    const recovered = actual.get(row.id)
    const uncertain = ['requested', 'unknown'].includes(row.callState) || row.callState === 'completed' && !row.resultText
    assert.equal(recovered.status, uncertain ? 'unknown' : 'pending', `${row.callState} with body ${!!row.resultText}`)
    assert.equal(captureResultUnconfirmed(recovered), uncertain)
    assert.equal(recovered.attempts, row.attempts)
    assert.deepEqual(recovered.budgetReservation, row.budgetReservation)
    assert.equal(recovered.resultText, row.resultText)
  }
  const once = fs.readFileSync(tasks)
  assert.equal(recoverCaptureTasks(root), 0)
  assert.deepEqual(fs.readFileSync(tasks), once)
})

test('property: adding a manual retry does not erase already reserved automatic calls', () => {
  const hour = 60 * 60 * 1000
  for (const year of [2024, 2026, 2030]) for (let month = 0; month < 12; month++) {
    for (const offset of [-hour, -1, 0, 1, hour]) {
      const at = new Date(year, month, 1).getTime() + offset
      const later = nextDayStart(at) + hour
      const old = { automaticCallDay: new Date(at).toISOString().slice(0, 10), automaticCalls: 2,
        automaticCallAt: at, lastCallAt: at }
      const modern = { ...old, automaticCallDay: dayKey(at), budgetReservation: { calendar: 'local' } }
      for (const original of [old, modern]) {
        assert.deepEqual(automaticBudget(original), { day: dayKey(at), calls: 2 })
        assert.deepEqual(automaticBudget({ ...original, manual: true, lastCallAt: later }), automaticBudget(original))
      }
      const midnight = nextDayStart(at)
      assert.equal(dayKey(midnight - 1), dayKey(at))
      assert.notEqual(dayKey(midnight), dayKey(at))
    }
  }
})

test('property: panel snapshots track latest revisions, reject stale retries and keep live budget separate', t => {
  const { root, tasks, turns } = fixture(t)
  const first = { id: taskId(1), revision: 2, status: 'unknown', callState: 'unknown',
    lastCallAt: NOW, continuationTaskIds: [], automaticCallDay: dayKey(NOW), automaticCalls: 1 }
  fs.writeFileSync(tasks, encode([first, { ...first, revision: 1, status: 'skipped' }]))
  fs.writeFileSync(turns, encode([{ id: turnId(1), status: 'done' }]))
  let now = NOW
  const pipeline = new CapturePipeline({ store: { root }, config: resolveConfig(), clock: () => now })
  t.after(() => pipeline.dispose())
  const read = fs.readFileSync
  const reads = new Map()
  fs.readFileSync = (path, ...args) => {
    if (path === tasks || path === turns) reads.set(path, (reads.get(path) ?? 0) + 1)
    return read(path, ...args)
  }
  syncBuiltinESMExports()
  t.after(() => { fs.readFileSync = read; syncBuiltinESMExports() })
  const detail = pipeline.status()
  const { tasks: projected, ...summary } = detail
  assert.deepEqual(pipeline.status({ includeTasks: false }), summary)
  assert.deepEqual([...reads.values()], [1, 1])
  assert.equal(detail.counts.unknown, 1)
  assert.equal(projected[0].recovery.requiresConfirmation, true)
  assert.equal(detail.budget.used, 1)
  projected[0].recovery.eligible = false
  projected[0].continuationTaskIds.push(taskId(2))
  summary.intakes.total = 730
  assert.equal(pipeline.status().tasks[0].recovery.eligible, true)
  assert.deepEqual(pipeline.status().tasks[0].continuationTaskIds, [])
  now = nextDayStart(now) + 20
  assert.equal(pipeline.status().budget.used, 0)
  assert.equal(pipeline.status().intakes.total, 1)
  assert.deepEqual([...reads.values()], [1, 1])

  const old = read(tasks)
  for (const options of [{ expectedRevision: 1 }, { expectedRevision: 2 }, { expectedRevision: 1, confirmUnknown: true }]) {
    assert.equal(pipeline.retry(first.id, options).ok, false)
    assert.deepEqual(read(tasks), old)
  }
  const replaced = encode([{ ...first, revision: 3 }, { ...first, revision: 1, status: 'skipped' }])
  assert.equal(Buffer.byteLength(replaced), old.length)
  const mtime = fs.statSync(tasks).mtime
  fs.writeFileSync(tasks + '.swap', replaced)
  fs.utimesSync(tasks + '.swap', mtime, mtime)
  fs.renameSync(tasks + '.swap', tasks)
  assert.equal(pipeline.status().tasks[0].revision, 3)
  fs.appendFileSync(turns, 'corrupt ledger line\n')
  assert.equal(pipeline.status().degraded, true)
  fs.rmSync(turns)
  assert.deepEqual(pipeline.status().intakes, { total: 0, pending: 0, corrupt: 0 })
})

test('startup reads an unchanged capture journal once and rechecks a concurrent revision or replacement', t => {
  const { root, tasks } = fixture(t)
  const first = { id: taskId(1), status: 'done', revision: 1, automaticCalls: 2, automaticCallDay: dayKey(NOW), automaticCallAt: NOW }
  const next = { ...first, revision: 2, automaticCalls: 7 }
  const read = fs.readFileSync
  for (const action of ['unchanged', 'append', 'replace', 'damaged', 'transient']) {
    fs.writeFileSync(tasks, encode([first]) + (action === 'damaged' ? 'broken\n' : ''))
    let reads = 0
    fs.readFileSync = function (file, ...args) {
      const data = read.call(this, file, ...args)
      if (file === tasks && ++reads === 1) {
        if (action === 'append') fs.appendFileSync(tasks, encode([next]))
        if (action === 'replace') {
          const old = fs.statSync(tasks)
          fs.writeFileSync(tasks + '.new', encode([next]))
          fs.utimesSync(tasks + '.new', old.atime, old.mtime)
          fs.renameSync(tasks + '.new', tasks)
        }
        if (action === 'transient') throw Object.assign(new Error('temporary read failure'), { code: 'EIO' })
      }
      return data
    }
    let pipeline
    try {
      syncBuiltinESMExports()
      pipeline = new CapturePipeline({ store: { root }, config: resolveConfig(), clock: () => NOW })
    } finally { fs.readFileSync = read; syncBuiltinESMExports() }
    try {
      assert.equal(pipeline.status().budget.used, ['append', 'replace'].includes(action) ? 7 : 2, action)
      assert.equal(reads, action === 'unchanged' ? 1 : 2, action)
    } finally { pipeline.dispose() }
  }
})
