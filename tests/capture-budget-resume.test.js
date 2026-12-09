import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import { CapturePipeline } from '../host/capture.js'
import { readCaptureTasks, updateCaptureTask } from '../host/capture-journal.js'
import { resolveConfig } from '../host/config.js'
import { MemoryStore } from '../host/store.js'
import { MemoryIndex } from '../host/search.js'

function fixture(t, limit = 1) {
  const root = mkdtempSync(join(tmpdir(), 'memory-budget-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let now = new Date(2026, 10, 7, 23, 59, 59).getTime(), calls = 0
  const store = new MemoryStore({ root, clock: () => now }).open()
  const index = new MemoryIndex().rebuild(store.listAll())
  const config = n => resolveConfig({ capture: { minTurnChars: 0, maxCallsPerDay: n } })
  const llm = { async resolveModelInfo() { return {} }, async *stream() {
    calls++
    yield { type: 'text-delta', text: '{"memories":[],"complete":true}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const create = (legacyLimit = limit) => {
    const p = new CapturePipeline({ store, index, clock: () => now, config: config(legacyLimit), ctx: { get: () => llm } })
    t.after(() => p.dispose())
    return p
  }
  const feed = (p, id) => {
    const s = { id: 'budget-session', header: { cwd: '/tmp/budget-project' }, requestHeader: () => ({ config: { provider: 'qa', model: 'test' } }) }
    p.observe(s, { type: 'user/message', data: { id, source: { kind: 'user' }, content: [{ type: 'text', text: '本项目使用 pnpm 安装依赖。' }] } })
    p.observe(s, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  return { root, create, feed, config, calls: () => calls, now: () => now, advance: ms => { now += ms } }
}

test('an upgraded queue finishes tasks parked until midnight without rewriting the completed receipts', async t => {
  const f = fixture(t), p = f.create()
  f.feed(p, 'first'); await p.flush()
  const completed = readCaptureTasks(f.root)[0]
  p.setConfig(f.config(0))
  f.feed(p, 'second'); await p.flush()
  const waiting = readCaptureTasks(f.root).find(t => t.status === 'pending')
  updateCaptureTask(f.root, waiting.id, { waitReason: 'daily-budget', resumeAt: new Date(2026, 10, 8).getTime() })
  p.dispose()
  assert.equal(f.calls(), 1)
  const next = f.create()
  await next.resume(); await next.resume()
  assert.equal(f.calls(), 2)
  const all = readCaptureTasks(f.root)
  assert.deepEqual(all.find(row => row.id === completed.id), completed)
  assert.equal(all.find(row => row.id === waiting.id).attempts, 1)
  assert.ok(all.every(row => row.status === 'done'))
  assert.deepEqual(next.status().budget, { used: 2 })
})

test('local midnight rolls over the usage display without sending or replaying any requests', async t => {
  const f = fixture(t), p = f.create()
  f.feed(p, 'first'); f.feed(p, 'second'); await p.flush()
  const receipts = readCaptureTasks(f.root)
  assert.deepEqual(p.status().budget, { used: 2 })
  f.advance(1100)
  await p.resume()
  assert.equal(f.calls(), 2)
  assert.deepEqual(p.status().budget, { used: 0 })
  assert.deepEqual(readCaptureTasks(f.root), receipts)
  f.feed(p, 'second-day'); await p.flush()
  assert.equal(f.calls(), 3)
  assert.deepEqual(p.status().budget, { used: 1 })
})

test('a legacy pause wakes pending work when automatic calls are enabled', async t => {
  const f = fixture(t, 0), p = f.create()
  f.feed(p, 'first'); await p.flush()
  assert.deepEqual(p.status().budget, { used: 0, automaticPaused: true })
  assert.equal(f.calls(), 0)
  p.setConfig(f.config(1))
  await yieldLoop(); await yieldLoop()
  assert.equal(f.calls(), 1)
})

test('manual recovery and unknown receipts never receive a second automatic request', async t => {
  const f = fixture(t), p = f.create()
  f.feed(p, 'first'); await p.flush()
  p.setConfig(f.config(0))
  f.feed(p, 'manual'); f.feed(p, 'unknown'); await p.flush()
  const pending = readCaptureTasks(f.root).filter(t => t.status === 'pending')
  updateCaptureTask(f.root, pending[1].id, { status: 'pending', callState: 'requested', attempts: 1 })
  assert.equal(p.retry(pending[0].id).ok, true)
  await p.flush()
  p.setConfig(f.config(1))
  await p.resume()
  assert.equal(f.calls(), 2)
  assert.equal(readCaptureTasks(f.root).find(t => t.id === pending[1].id).callState, 'unknown')
})

test('legacy UTC call receipts still count after a local-calendar upgrade', async t => {
  const f = fixture(t)
  f.advance(30 * 60_000 + 1000) // 00:30 local: the UTC and local dates differ in Asia/Shanghai.
  const p = f.create()
  f.feed(p, 'first'); await p.flush(); p.dispose()
  const task = readCaptureTasks(f.root)[0]
  updateCaptureTask(f.root, task.id, { automaticCallAt: undefined,
    automaticCallDay: new Date(task.lastCallAt).toISOString().slice(0, 10),
    budgetReservation: { ...task.budgetReservation, calendar: undefined, at: undefined } })
  const next = f.create(); f.feed(next, 'second'); await next.flush()
  assert.equal(f.calls(), 2)
  assert.deepEqual(next.status().budget, { used: 2 })
})
