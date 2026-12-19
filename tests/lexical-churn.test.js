import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryIndex } from '../host/search.js'

const now = 1_780_000_000_000
const options = { now, projectKey: 'one', limit: 19, offset: 14 }
function row(i) {
  return {
    id: 'r' + i, scope: 'project', projectKey: i % 7 ? 'one' : 'two',
    content: '备份计划 中文 SQLite ref_' + i, kind: i % 2 ? 'decision' : 'fact',
    status: i % 13 ? 'active' : 'candidate', updatedAt: now - (i % 5),
    validFrom: i % 17 ? null : now + 10, validTo: i % 29 ? null : now + 20,
    topic: 'group' + (i % 3),
  }
}
const accelerated = () => new MemoryIndex({ accelerateRebuild: true })

test('CJK dictionary collisions keep exact token IDs, postings and term order', () => {
  // Many more distinct symbols than the front dictionary can hold.
  const rows = Array.from({length: 640}, (_, i) => ({
    ...row(i), tags: ['ＡＢＣ', '甲乙', '가나', 'あア', '𠮷', '㐀'],
    content: Array.from({length: 20}, (_, j) =>
      String.fromCharCode(0x4e00 + ((i * 20 + j) % 10000))).join('') + '甲乙甲 \ud800',
  }))
  const index = accelerated().rebuild(rows)
  assert.equal(index.rebuildBackend, 'rust-wasm')
  assert.deepEqual(index.snapshot(), new MemoryIndex().rebuild(rows).snapshot())
})

test('mixed edits and removals retain Rust scoring across packed cleanup and cache restore', () => {
  const rows = Array.from({ length: 5200 }, (_, i) => row(i))
  const js = new MemoryIndex().rebuild(rows)
  const fast = accelerated().rebuild(rows)
  let seed = 19
  for (let pass = 0; pass < 3; pass++) {
    if (pass === 2) fast.restore(fast.snapshot())
    for (let edit = 0; edit < 2049; edit++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      const i = seed % rows.length
      const change = { ...rows[i], tags: ['修订', 'added' + (seed % 29)], revision: edit + 2 }
      for (const index of [fast, js]) {
        if (edit % 19 === 0) index.remove(change.id)
        index.upsert(change)
      }
    }
    assert.deepEqual(fast.snapshot(), js.snapshot())
    const calls = fast.queryMetrics.rustScores
    for (const delta of [0, 10, 20]) {
      const filter = { ...options, now: now + delta, kinds: ['fact'], topic: 'group0' }
      const query = '中文 备份计划 SQLite 修订 added19'
      assert.deepEqual(fast.searchPage(query, filter), js.searchPage(query, filter))
      const predicate = { ...filter, eligible: r => !r.id.endsWith('7'), acceptRanked: r => !r.id.endsWith('5') }
      assert.deepEqual(fast.search(query, predicate), js.search(query, predicate))
    }
    assert.ok(fast.queryMetrics.rustScores > calls)
    assert.equal(fast.queryMetrics.fallbacks, 0)
  }
})

test('postings keep slot ordinals above 65535 after edits cross a packed cleanup', () => {
  const rows = Array.from({length: 63500}, (_, i) => ({...row(i), content: '共同'}))
  const fast = accelerated().rebuild(rows)
  for (let i = 0; i < 2049; i++) fast.upsert({...rows[i], content: '共同 更新 ref_' + i})
  const hits = fast.search('ref_2048', { now, statuses: ['active', 'candidate'] })
  assert.equal(hits[0].record.id, 'r2048')
})
