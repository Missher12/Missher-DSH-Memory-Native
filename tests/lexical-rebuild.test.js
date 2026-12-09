import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryIndex } from '../host/search.js'

const PROJECT = 'a'.repeat(16), OTHER = 'b'.repeat(16)
const options = { projectKey: PROJECT, now: 1_796_160_000_000, limit: 25 }
const record = (id, content, fields) => ({
  id, content, scope: 'project', projectKey: PROJECT, kind: 'fact', status: 'active',
  updatedAt: 1_796_159_999_000, ...fields,
})
const records = [
  record('first', 'ＱＡ_42 Kernel Å é ㍿ 甲乙甲\ud800丙㐀，힣カた 𝙎𝙬𝙞𝙛𝙩 𠮷', {
    tags: ['ﬃ release', '温度'], topic: '权重权重',
  }),
  record('only-here', 'only_this_project 中文匹配'),
  record('foreign', 'only_other_project 世界遗忘', { projectKey: OTHER }),
  record('expired', 'only_this_project', { validTo: 1_796_159_000_000 }),
  record('long', '遗'.repeat(2048), { status: 'candidate' }),
  // Historical arrays can contain an empty document, or the same ID in two scopes.
  record('empty', '😊 ß'),
  record('only-here', 'duplicate in another project', { projectKey: OTHER }),
  null,
  { content: 'missing identifier' },
  ...Array.from({ length: 620 }, (_, i) => record('record-' + i, 'SQLite 重建 المشروع 録画中文 版本 ' + (i % 19), {
    tags: ['qa', ' sqlite ' + (i % 5)], topic: '历史备份',
  })),
]

test('Rust rebuild preserves the packed index and search results through the next edit and forget', () => {
  const reference = new MemoryIndex().rebuild(records)
  const rebuilt = new MemoryIndex({ accelerateRebuild: true }).rebuild(records)
  assert.equal(rebuilt.rebuildBackend, 'rust-wasm')
  assert.deepEqual(rebuilt.snapshot(), reference.snapshot())
  assert.deepEqual(rebuilt.search('only_other_project', options), [])
  assert.equal(rebuilt.search('only_other_project', { ...options, projectKey: OTHER })[0].record.id, 'foreign')

  for (const index of [reference, rebuilt]) {
    index.upsert(record('record-100', '新版 SQLite only_edited'))
    assert.equal(index.remove('first'), true)
  }
  for (const query of ['QA_42', 'only_edited', 'SQLite 历史', '中文 版本', 'only_this_project']) {
    for (const offset of [0, 25]) {
      assert.deepEqual(rebuilt.searchPage(query, { ...options, offset }), reference.searchPage(query, { ...options, offset }))
    }
  }
  assert.deepEqual(rebuilt.snapshot(), reference.snapshot())
})

test('a WASM trap during rebuild immediately returns the original JS result', (t) => {
  const Instance = WebAssembly.Instance
  let traps = 0
  t.mock.method(WebAssembly, 'Instance', function (module, imports) {
    const instance = new Instance(module, imports)
    if (!Object.hasOwn(instance.exports, 'lexical_finish')) return instance
    return { exports: { ...instance.exports, lexical_finish() {
      traps++
      throw new WebAssembly.RuntimeError('test trap')
    } } }
  })
  const reference = new MemoryIndex().rebuild(records)
  const rebuilt = new MemoryIndex({ accelerateRebuild: true }).rebuild(records)
  assert.equal(traps, 1)
  assert.equal(rebuilt.rebuildBackend, 'javascript')
  assert.deepEqual(rebuilt.snapshot(), reference.snapshot())
})

test('cache writing borrows compact Rust index arrays before edits and forgets', () => {
  const input = records.filter(row => row?.id !== 'long')
  const index = new MemoryIndex({ accelerateRebuild: true }).rebuild(input)
  const packed = index.cacheSnapshot()
  assert.strictEqual(index.cacheSnapshot().docs.terms, packed.docs.terms)
  assert.strictEqual(index.cacheSnapshot().postings.slots, packed.postings.slots)
  assert.notStrictEqual(index.snapshot().docs.terms, packed.docs.terms)
  assert.ok(packed.postings.slots instanceof Uint16Array)
  assert.ok(packed.postings.freqs instanceof Uint8Array)
  assert.ok(packed.docs.freqs instanceof Uint8Array)

  index.upsert(record('record-100', '新版 SQLite only_edited'))
  assert.deepEqual(index.cacheSnapshot(), index.snapshot())
  index.rebuild(input)
  assert.equal(index.remove('first'), true)
  assert.deepEqual(index.cacheSnapshot(), index.snapshot())
})
