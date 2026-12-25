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

test('compact Rust postings match JS at frequency width transitions, including a legacy long field', () => {
  for (const times of [1, 255, 256, 65535, 65536]) {
    const input = Array.from({ length: 520 }, (_,i) => record('row-'+i,
      i === 519 ? 'polar '.repeat(times) : 'polar archive ' + (i % 11)))
    const native = new MemoryIndex({ accelerateRebuild:true }).rebuild(input)
    const reference = new MemoryIndex().rebuild(input)
    assert.equal(native.rebuildBackend, 'rust-wasm')
    const packed = native.cacheSnapshot()
    assert.equal(packed.postings.freqs.BYTES_PER_ELEMENT, times <= 255 ? 1 : times <= 65535 ? 2 : 4)
    assert.equal(packed.postings.slots.BYTES_PER_ELEMENT, 2)
    assert.deepEqual(native.searchPage('polar', options), reference.searchPage('polar', options))
    assert.deepEqual(native.snapshot(),reference.snapshot())
  }
})

test('a slot just above 65535 remains visible instead of aliasing the first document', () => {
  const rows = Array.from({ length: 65537 }, (_,i) => record('wide-'+i, i===65536?'last_unique':'item'))
  const index = new MemoryIndex({ accelerateRebuild:true }).rebuild(rows)
  assert.equal(index.rebuildBackend, 'rust-wasm')
  assert.ok(index.cacheSnapshot().postings.slots instanceof Uint32Array)
  assert.deepEqual(index.search('last_unique',options).map(x=>x.record.id),['wide-65536'])
  assert.equal(index.remove('wide-65536'),true)
  assert.equal(index.search('last_unique',options).length,0)
  assert.equal(index.size,65536)
})

test('dense facet windows and live predicates preserve filtering, ID order, scores and all boundary ties', () => {
  const kinds=['preference','fact','decision','episode'], topics=['alpha','Beta','__proto__','constructor','one','',null]
  let seed=72341
  const rnd=n=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n)
  const input=Array.from({length:3200},(_,i)=>record('tied-'+i,
    'common '.repeat(1+rnd(3))+'归档 项目 资料 q'+rnd(60),{
      kind:kinds[rnd(kinds.length)],topic:topics[rnd(topics.length)],updatedAt:options.now-rnd(4),
      projectKey:i%4===0?OTHER:PROJECT,status:i%5===0?'archived':'active',
      validFrom:i%8===2?options.now+8:null,validTo:i%9===3?options.now+15:null,
    }))
  const ref=new MemoryIndex().rebuild(input),fast=new MemoryIndex({accelerateRebuild:true}).rebuild(input)
  for(let j=0;j<48;j++){
    const request={...options,projectKey:j%4===1?OTHER:PROJECT,now:options.now+[0,8,15,-4,9,16][j%6],
      limit:[1,7,21][j%3],offset:7*(j%4)}
    if(j%3===1)request.kinds=['fact','decision']
    if(j%5===2)request.topic=topics[j%5]
    if(j%7===2)request.statuses=['archived','active']
    if(j%8===3)request.includeExpired=true
    const query='common 资料 q'+rnd(60)
    const left=ref.searchPage(query,request),right=fast.searchPage(query,request)
    assert.deepEqual(right,left)
    assert.deepEqual(Object.keys(right.topicCounts),Object.keys(left.topicCounts))
    assert.deepEqual(Object.keys(right.kindCounts),Object.keys(left.kindCounts))
    for(const modulus of [2,5]){
      const filter=r=>Number(r.id.split('-')[1])%modulus===1
      const accepted=fast.search(query,{...request,acceptRanked:filter})
      assert.deepEqual(accepted,ref.search(query,{...request,eligible:filter}))
    }
    if(j%10===0){
      const i=rnd(input.length)
      const r={...input[i],kind:'decision',status:'active',updatedAt:options.now+j,topic:'after-refresh'}
      fast.revise(r);ref.upsert(r)
    }
  }
  assert.ok(fast.queryMetrics.rustRanks>0)
  assert.equal(fast.queryMetrics.fallbacks,0)
})

test('a long document keeps its exact score breakdown after restore and dropping more than 2048 stale postings', () => {
  const tail = Array.from({length: 4300}, (_, i) => record('other-' + i, 'short text'))
  for (const n of [65536, 70000]) {
    const text = 'meteor '.repeat(n)
    for (const accelerated of [false, true]) {
      const create = () => new MemoryIndex({ accelerateRebuild: accelerated })
      const index = create().rebuild([record('large', text), ...tail])
      const verify = target => {
        const hits = target.search('meteor', options)
        assert.deepEqual(hits.map(hit => hit.record.id), ['large'])
        assert.ok(hits[0].score > 0)
        assert.equal(hits[0].termScores[0].value, hits[0].score)
        const { docs, slotById } = target.cacheSnapshot()
        assert.equal(docs.freqs[docs.offsets[slotById.get('large')]], n)
      }
      verify(index)
      const reopened = create().restore(index.snapshot())
      verify(reopened)
      for (let i=0;i<2049;i++) reopened.remove('other-' + i)
      verify(reopened)
      reopened.upsert(record('large', text))
      verify(reopened)
      const invalid = reopened.snapshot()
      invalid.docs.freqs = Uint16Array.from(invalid.docs.freqs)
      assert.throws(() => create().restore(invalid), /truncated/)
    }
  }
})
