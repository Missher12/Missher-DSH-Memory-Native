import { temporaryRoot } from './temporary-root.js'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'
import { MemoryStore } from '../host/store.js'

function context() {
  const handlers = {}
  return { handlers, ctx: {
    get() {}, on(name, handler) { handlers[name] = handler }, effect() {},
    logger: { info() {}, warn() {} },
  } }
}

test('normal activation creates a reusable derived cache beside the authority', async (t) => {
  const root = temporaryRoot(t, 'dsh-memory-cache-')
  const store = new MemoryStore({ root }).open()
  assert.ok(store.write({ scope: 'global', kind: 'fact', content: '持久测试选择中文输出', confidence: 0.9 }).ok)
  const { ctx, handlers } = context()
  apply(ctx, { dataDir: root })
  assert.equal(typeof handlers['agent/pre-step'], 'function')
  assert.equal(existsSync(join(root, 'derived-index-v1.bin')), true)
  await new Promise(resolve => setTimeout(resolve, 20))
})

import { appendFileSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync, unlinkSync } from 'node:fs'
import { openMemoryRuntime } from '../host/startup.js'
import { MemoryIndex } from '../host/search.js'
import { buildRecord } from '../host/records.js'
import { computeActivity, computeProfile, computeStats, knowledgeGraph } from '../host/remote-contract.js'
import { createPanelBackend } from '../host/remote.js'
import { deriveProfile } from '../host/profile.js'
import zlib from 'node:zlib'
import { packRecords, unpackRecords, rememberAuthority } from '../host/cache-records.js'
import { packCacheParts, unpackCache } from '../host/cache-binary.js'

const packCache = data => Buffer.concat(packCacheParts(data))

const fixedNow = 1_750_000_000_000
const scopeA = [{ scope: 'project', projectKey: 'project-a' }]
const scopeB = [{ scope: 'project', projectKey: 'project-b' }]
const globalScope = [{ scope: 'global', projectKey: null }]

function createFixture(t) {
  const root = temporaryRoot(t, 'dsh-memory-cache-behavior-')
  const store = new MemoryStore({ root, clock: () => fixedNow }).open()
  for (const input of [
    { id: 'a', scope: 'project', projectKey: 'project-a', content: 'ALPHA old 项目使用中文检索', kind: 'fact' },
    { id: 'b', scope: 'project', projectKey: 'project-b', content: '项目使用中文检索 secretB', kind: 'fact' },
    { id: 'g', scope: 'global', content: '用户偏好中文检索时保留原文', kind: 'preference' },
  ]) {
    const { id, ...rest } = input
    assert.ok(store.write({ ...rest, confidence: 0.9, tags: ['中文'] }, { id }).ok)
  }
  return root
}

const search = (runtime, query, projectKey = 'project-a') => runtime.index.searchPage(query, {
  projectKey, now: fixedNow, limit: 10, offset: 0,
})

function storedCache(root) {
  const cache = readFileSync(join(root, 'derived-index-v1.bin'))
  const payloadOffset = Math.ceil((4 + cache.readUInt32BE(0)) / 8) * 8
  return unpackCache(cache.subarray(payloadOffset))
}

test('fresh cache restores full records, profile, scoring and project isolation', (t) => {
  const root = createFixture(t)
  const first = openMemoryRuntime({ root, clock: () => fixedNow })
  assert.equal(first.metrics.cacheHit, false)
  const packed = storedCache(root).index
  assert.ok(packed.docs.freqs instanceof Uint8Array)
  assert.ok(packed.postings.slots instanceof Uint8Array)
  assert.ok(packed.postings.freqs instanceof Uint8Array)
  const reference = new MemoryIndex().rebuild(new MemoryStore({ root }).open().listAll())
  first.dispose()
  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  for (const query of ['中文 检索', 'ALPHA old', 'secretB', 'missing']) {
    const options = { projectKey: 'project-a', now: fixedNow, limit: 10, offset: 0 }
    assert.deepEqual(reopened.index.searchPage(query, options), reference.searchPage(query, options))
  }
  assert.deepEqual(search(reopened, 'secretB').hits, [])
  assert.equal(search(reopened, 'secretB', 'project-b').hits[0].record.id, 'b')
  assert.match(reopened.profile(2, fixedNow).traits[0].statement, /保留原文/u)
  assert.deepEqual(reopened.store.find('a', scopeA), new MemoryStore({ root }).open().find('a', scopeA))
})

test('a short vectored cache write is completed and opens on the next boot', (t) => {
  const root = createFixture(t)
  const writeVectors = fs.writevSync
  const mock = t.mock.method(fs, 'writevSync', (fd, parts) =>
    writeVectors(fd, [parts[0], parts[1].subarray(0, 7)]))
  syncBuiltinESMExports()
  let runtime
  try {
    runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    runtime?.dispose()
  }
  assert.equal(mock.mock.callCount(), 1)
  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  assert.equal(search(reopened, 'ALPHA old').hits[0].record.id, 'a')
})

test('cache scopes without aggregates can be updated before first stats and aggregates stay out of the cache', (t) => {
  const root = createFixture(t)
  const initial = openMemoryRuntime({ root, clock: () => fixedNow })
  initial.dispose()
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  assert.equal(runtime.metrics.cacheHit, true)
  assert.equal(runtime.store.snapshot().get('project:project-a').aggregate, null)

  runtime.store.update('a', { content: 'OMEGA cached update before statistics' }, scopeA)
  assert.ok(runtime.store.write({ kind: 'fact', scope: 'project', projectKey: 'project-a', confidence: .9,
    content: 'Added before the first aggregate is built.' }, { id: 'added-before-stats', now: fixedNow }).ok)
  const backend = createPanelBackend({ store: runtime.store, index: runtime.index, config: {}, root })
  const stats = computeStats(backend, { scope: 'project', projectKey: 'project-a' })
  assert.equal(stats.total, 4)
  assert.equal(stats.active, 4)
  assert.equal(computeActivity(backend, { scope: 'project', projectKey: 'project-a', days: 730 }).total, 2)

  const packed = packRecords(runtime.store.snapshot(), runtime.index.snapshot(), runtime.graph())
  assert.ok(packed.scopes.every(([, state]) => !Object.hasOwn(state, 'aggregate')))
})

test('packed postings pick a wider array before a value would overflow', (t) => {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const packed = storedCache(root)
  const values = Uint32Array.of(0, 255, 256, 65535, 65536, 100000)
  const cases = [
    { sample: values.subarray(0, 2), type: Uint8Array },
    { sample: values.subarray(0, 4), type: Uint16Array },
    { sample: values, type: Uint32Array },
  ]
  for (const { sample, type } of cases) {
    const postings = { ...packed.index.postings, slots: sample, freqs: sample }
    const decoded = unpackCache(packCache({ ...packed, index: { ...packed.index, postings } })).index.postings
    assert.deepEqual(decoded.slots, type.from(sample))
    assert.deepEqual(decoded.freqs, type.from(sample))
  }
})

test('packed dates and index lookups preserve complete values and slot ownership', (t) => {
  const root = createFixture(t)
  const store = new MemoryStore({ root }).open()
  for (let i = 0; i < 24; i++) {
    assert.ok(store.write({
      scope: 'project', projectKey: 'project-a', kind: 'fact', confidence: 0.9,
      content: `Archived experiment record ${i}`, validFrom: i % 2 === 0 ? fixedNow - i : null,
    }, { id: `date-${i}`, now: fixedNow + i + 1 }).ok)
  }
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const checkpoint = storedCache(root)
  const dateValues = checkpoint.records.columns.find(column => column.values.includes(fixedNow + 24))?.values
  assert.ok(dateValues instanceof Float64Array)
  assert.ok(dateValues.includes(fixedNow + 1))
  const validFrom = checkpoint.records.columns.find(column => column.values.includes(fixedNow - 22))?.values
  assert.ok(Array.isArray(validFrom))
  assert.ok(validFrom.includes(null))

  // Old stores can contain the same ID in more than one slot. Preserve the
  // lookup after removal even if an earlier occurrence is still in the index.
  const a = runtime.store.find('a', scopeA)
  const b = runtime.store.find('b', scopeB)
  const index = new MemoryIndex().rebuild([a, a, b])
  assert.ok(index.remove(a.id))
  const packed = packRecords(runtime.store.snapshot(), index.snapshot(), runtime.graph())
  const decoded = unpackCache(packCache({ ...packed, profile: checkpoint.profile }))
  assert.deepEqual(decoded.index.slotById, packed.index.slotById)
  assert.deepEqual(decoded.index.termIds, packed.index.termIds)
  assert.deepEqual(decoded.index.slots, packed.index.slots)
  assert.equal(decoded.index.slotById.has(a.id), false)

  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  assert.deepEqual(reopened.store.find('date-23', scopeA), store.find('date-23', scopeA))
})

test('write callbacks keep the index current without enumerating the whole library for views', (t) => {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  let listCalls = 0
  const listAll = runtime.store.listAll.bind(runtime.store)
  runtime.store.listAll = (...args) => { listCalls++; return listAll(...args) }

  const replacement = buildRecord({ scope: 'project', projectKey: 'project-a', kind: 'fact',
    content: '新的替换记录提供 ZETA 功能', confidence: .9 }, { now: fixedNow, id: 'replacement' })
  assert.ok(replacement.ok)
  runtime.store.replace('a', replacement.record)
  runtime.store.remove('g', globalScope)
  assert.equal(search(runtime, 'ZETA').hits[0].record.id, 'replacement')
  assert.equal(search(runtime, '保留原文').hits.some(hit => hit.record.id === 'g'), false)
  assert.equal(listCalls, 0)

  const graph = runtime.graph()
  assert.equal(graph.total, 3)
  assert.ok(graph.records.some(record => record.id === 'replacement'))
  assert.ok(!graph.records.some(record => record.id === 'g'))
  assert.equal(runtime.profile(2, fixedNow).total, 0)
})

test('cached search honors validFrom for present and missing timestamps', async (t) => {
  const root = temporaryRoot(t, 'dsh-memory-cache-valid-from-')
  const store = new MemoryStore({ root, clock: () => fixedNow }).open()
  assert.ok(store.write({ id: 'future', scope: 'project', projectKey: 'project-a', kind: 'fact',
    content: 'FUTURE-CACHE-VALUE', validFrom: fixedNow + 1000, confidence: 0.9 }, { id: 'future' }).ok)
  const dir = join(root, 'projects', 'project-a')
  mkdirSync(dir, { recursive: true })
  const legacy = { id: 'missing-time', kind: 'fact', status: 'active', revision: 1, scope: 'project',
    projectKey: 'project-a', content: 'MISSING-TIME-VALUE', updatedAt: fixedNow }
  writeFileSync(join(dir, 'memories.jsonl'), `${JSON.stringify(legacy)}\n`, { flag: 'a' })
  const first = openMemoryRuntime({ root, clock: () => fixedNow })
  assert.equal(search(first, 'FUTURE-CACHE-VALUE').hits.some(hit => hit.record.id === 'future'), false)
  assert.equal(search(first, 'MISSING-TIME-VALUE').hits[0].record.id, 'missing-time')
  first.dispose()
  await new Promise(resolve => setTimeout(resolve, 450))
  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  assert.equal(search(reopened, 'FUTURE-CACHE-VALUE').hits.some(hit => hit.record.id === 'future'), false)
  assert.equal(search(reopened, 'MISSING-TIME-VALUE').hits[0].record.id, 'missing-time')
})

test('writes, replacement, deletion, import and purge refresh the cache automatically', async (t) => {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  runtime.store.update('a', { content: 'OMEGA new 项目改用稳定检索' }, scopeA)
  assert.equal(search(runtime, 'ALPHA').hits.length, 0)
  assert.equal(search(runtime, 'OMEGA').hits[0].record.id, 'a')
  runtime.store.remove('g', globalScope)
  assert.equal(search(runtime, '保留原文').hits.some((hit) => hit.record.id === 'g'), false)
  assert.equal(runtime.profile(2, fixedNow).total, 0)
  const replacement = buildRecord({ scope: 'project', projectKey: 'project-a', kind: 'fact',
    content: '新的替换记录提供 ZETA 功能', confidence: 0.9 }, { id: 'replacement', now: fixedNow })
  assert.ok(replacement.ok)
  runtime.store.replace('a', replacement.record)
  assert.equal(search(runtime, 'OMEGA').hits.length, 0)
  assert.equal(search(runtime, 'ZETA').hits[0].record.id, 'replacement')
  const imported = buildRecord({ scope: 'project', projectKey: 'project-b', kind: 'fact',
    content: '项目乙导入的 SIGMA 记录', confidence: 0.9 }, { id: 'imported', now: fixedNow })
  assert.ok(imported.ok)
  assert.equal(runtime.store.importData({ projects: { 'project-b': [imported.record] } }).imported, 1)
  assert.equal(search(runtime, 'SIGMA').hits.length, 0)
  assert.equal(search(runtime, 'SIGMA', 'project-b').hits[0].record.id, 'imported')
  const staged = join(root, 'derived-index-v1.bin.100.00000000-0000-4000-8000-000000000000.tmp')
  writeFileSync(staged, readFileSync(join(root, 'derived-index-v1.bin')))
  assert.equal(runtime.store.purge('b', scopeB), true)
  assert.equal(existsSync(join(root, 'derived-index-v1.bin')), false, 'purge invalidates the copy containing that record immediately')
  assert.equal(existsSync(staged), false, 'purge also removes any abandoned staged copy')
  await new Promise(resolve => setTimeout(resolve, 450))
  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  assert.equal(reopened.store.find('a', scopeA).status, 'superseded')
  assert.equal(reopened.store.find('g', globalScope).status, 'deleted')
  assert.equal(reopened.store.find('b', scopeB), undefined)
  assert.equal(search(reopened, 'ZETA').hits[0].record.id, 'replacement')
  assert.equal(search(reopened, 'SIGMA', 'project-b').hits[0].record.id, 'imported')
  assert.ok(reopened.store.history('a', scopeA).length >= 2)
})

test('a small append keeps the checkpoint and replays through the ordinary startup path', async (t) => {
  const root = createFixture(t), cache = join(root, 'derived-index-v1.bin')
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const before = statSync(cache, { bigint: true })
  runtime.store.update('a', { content: 'CHECKPOINT-NEXT 普通项目修订' }, scopeA)
  runtime.store.update('g', { content: '我希望查看新版原文。' }, globalScope)
  assert.ok(runtime.store.write({ kind: 'fact', scope: 'project', projectKey: 'new-project',
    content: 'NEW-SCOPE-DELTA 外来项目', confidence: .9 }, { id: 'new-scope-record' }).ok)
  await new Promise(resolve => setTimeout(resolve, 420))
  const after = statSync(cache, { bigint: true })
  assert.deepEqual([after.ino, after.mtimeNs, after.size], [before.ino, before.mtimeNs, before.size])
  runtime.dispose()
  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  assert.equal(reopened.metrics.replayedRevisions, 3)
  assert.equal(search(reopened, 'CHECKPOINT-NEXT').hits[0]?.record.id, 'a')
  assert.deepEqual(search(reopened, 'ALPHA').hits, [])
  assert.deepEqual(search(reopened, 'NEW-SCOPE-DELTA').hits, [])
  assert.equal(search(reopened, 'NEW-SCOPE-DELTA', 'new-project').hits[0]?.record.id, 'new-scope-record')
  assert.equal(reopened.store.find('b', scopeB).revision, 1)
  assert.deepEqual(reopened.profile(10, fixedNow), deriveProfile(reopened.store.listAll(), { now: fixedNow, limit: 10 }))
  assert.ok(reopened.graph().records.some(record => record.id === 'a' && record.content.includes('CHECKPOINT-NEXT')))
})

test('an append atop rewritten bytes and an incomplete trailing line both fall back to the authority', (t) => {
  for (const mode of ['rewritten-prefix', 'partial-last-line']) {
    const root = createFixture(t)
    openMemoryRuntime({ root, clock: () => fixedNow }).dispose()
    const file = join(root, 'projects', 'project-a', 'memories.jsonl')
    const stamp = statSync(file)
    const original = readFileSync(file, 'utf8')
    if (mode === 'rewritten-prefix') {
      // Keep this inode and restore the mtime. Growing a file is only a hint.
      const edited = original.replace('ALPHA old', 'OMEGA new')
      assert.equal(Buffer.byteLength(edited), Buffer.byteLength(original))
      const row = { ...JSON.parse(original), id: 'new-theta', content: 'NEW-THETA' }
      writeFileSync(file, edited + JSON.stringify(row) + '\n')
      utimesSync(file, stamp.atime, stamp.mtime)
      assert.equal(statSync(file).ino, stamp.ino)
    } else {
      appendFileSync(file, '{"id":"truncated","revision":2')
    }
    const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
    try {
      assert.equal(reopened.metrics.cacheHit, false)
      if (mode === 'rewritten-prefix') {
        assert.deepEqual(search(reopened, 'ALPHA').hits, [])
        assert.equal(search(reopened, 'OMEGA').hits[0]?.record?.id, 'a')
        assert.equal(reopened.store.find('new-theta', scopeA).content, 'NEW-THETA')
      } else {
        assert.equal(search(reopened, 'ALPHA').hits[0]?.record?.id, 'a')
        assert.equal(reopened.store.find('truncated', scopeA), undefined)
      }
    } finally { reopened.dispose() }
  }
})

test('a large group of appends is folded into the next checkpoint', async (t) => {
  const root = createFixture(t), cache = join(root, 'derived-index-v1.bin')
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const before = statSync(cache, { bigint: true }).ino
  const batch = Array.from({ length: 513 }, (_, i) => buildRecord({
    ...scopeA[0], kind: 'fact', content: 'BOUNDED-CHECKPOINT entry ' + i, confidence: .9,
  }, { id: 'capped-entry-' + i, now: fixedNow }).record)
  assert.equal(runtime.store.appendBatch(batch).length, 513)
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.notEqual(statSync(cache, { bigint: true }).ino, before)
  runtime.dispose()
  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  assert.equal(reopened.metrics.replayedRevisions, 0)
  assert.equal(reopened.store.find('capped-entry-512', scopeA).content, 'BOUNDED-CHECKPOINT entry 512')
  assert.equal(reopened.store.find('capped-entry-512', scopeB), undefined)
})

test('refreshing one externally changed project updates its search index without scanning the whole store', t => {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const writer = new MemoryStore({ root, clock: () => fixedNow }).open()
  assert.ok(writer.write({ id: 'external-a', scope: 'project', projectKey: 'project-a', kind: 'fact',
    content: 'CROSS-PROCESS-SHARED-VALUE', confidence: .9 }, { id: 'external-a', now: fixedNow }).ok)

  let listAllCalls = 0
  const listAll = runtime.store.listAll.bind(runtime.store)
  runtime.store.listAll = (...args) => { listAllCalls++; return listAll(...args) }
  let listProjectsCalls = 0
  const listProjects = runtime.store.listProjects.bind(runtime.store)
  runtime.store.listProjects = (...args) => { listProjectsCalls++; return listProjects(...args) }
  assert.equal(runtime.refreshScope('project', 'project-a'), true)
  assert.equal(listAllCalls, 0, 'routine project refresh must not invoke the full-store rebuild path')
  assert.equal(search(runtime, 'CROSS-PROCESS-SHARED-VALUE', 'project-a').hits[0].record.id, 'external-a')
  assert.equal(runtime.synchronize('project-a'), true, 'the next native DSH sync must refresh only the active project and global scope')
  assert.equal(listProjectsCalls, 0, 'active-project refresh must not enumerate every project')
  assert.equal(listAllCalls, 0, 'the active-project sync must not rebuild the whole store')
  assert.equal(search(runtime, 'CROSS-PROCESS-SHARED-VALUE', 'project-a').hits[0].record.id, 'external-a')
  assert.equal(runtime.refreshScope('project', 'project-a'), false, 'unchanged file stamps are a cheap no-op')
  runtime.store.listProjects = listProjects
  assert.equal(runtime.synchronize('project-a'), false)
  assert.equal(listAllCalls, 0)
})

test('corrupt or missing cache and same-size external rewrites recover from the authority', (t) => {
  const root = createFixture(t)
  const live = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => live.dispose())
  const file = join(root, 'projects', 'project-a', 'memories.jsonl')
  const originalStat = statSync(file)
  const original = readFileSync(file, 'utf8')
  const changed = original.replace('ALPHA old', 'OMEGA new')
  assert.equal(Buffer.byteLength(original), Buffer.byteLength(changed))
  writeFileSync(file, changed)
  utimesSync(file, originalStat.atime, originalStat.mtime)
  assert.equal(live.synchronize(), true)
  assert.equal(search(live, 'ALPHA').hits.length, 0)
  assert.equal(search(live, 'OMEGA').hits[0].record.id, 'a')
  live.dispose()
  let rebuilt = openMemoryRuntime({ root, clock: () => fixedNow })
  assert.equal(rebuilt.metrics.cacheHit, false)
  assert.equal(search(rebuilt, 'OMEGA').hits[0].record.id, 'a')
  rebuilt.dispose()
  const cache = join(root, 'derived-index-v1.bin')
  const bytes = readFileSync(cache)
  bytes[bytes.length - 1] ^= 0xff
  writeFileSync(cache, bytes)
  rebuilt = openMemoryRuntime({ root, clock: () => fixedNow })
  assert.equal(rebuilt.metrics.cacheHit, false)
  assert.equal(search(rebuilt, 'OMEGA').hits[0].record.id, 'a')
  rebuilt.dispose()
  unlinkSync(cache)
  rebuilt = openMemoryRuntime({ root, clock: () => fixedNow })
  assert.equal(rebuilt.metrics.cacheHit, false)
  assert.equal(search(rebuilt, 'OMEGA').hits[0].record.id, 'a')
  rebuilt.dispose()
})

test('cached search preserves large term frequencies accepted by the authority', (t) => {
  const root = temporaryRoot(t, 'dsh-memory-cache-long-')
  const dir = join(root, 'global')
  mkdirSync(dir, { recursive: true })
  const record = { id: 'large', kind: 'fact', status: 'active', revision: 1, scope: 'global', projectKey: null,
    content: 'alpha '.repeat(70_000), updatedAt: fixedNow }
  writeFileSync(join(dir, 'memories.jsonl'), `${JSON.stringify(record)}\n`)
  const first = openMemoryRuntime({ root, clock: () => fixedNow })
  const expected = first.index.search('alpha', { now: fixedNow })[0]
  assert.ok(storedCache(root).index.postings.freqs instanceof Uint32Array)
  first.dispose()
  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  const actual = reopened.index.search('alpha', { now: fixedNow })[0]
  assert.equal(actual.score, expected.score)
  assert.deepEqual(actual.termScores, expected.termScores)
  assert.equal(actual.record.content, record.content)
})

test('cached profile and all-scope graph match the original panel computations', (t) => {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const config = { capture: { enabled: false }, inject: { enabled: true }, obsidian: { vaultPath: null } }
  const normal = { store: runtime.store, index: runtime.index, root, config }
  const cached = { ...normal, getProfile: runtime.profile, getGraphRecords: runtime.graph }
  const originalNow = Date.now
  Date.now = () => fixedNow
  try {
    assert.deepEqual(computeProfile(cached, { limit: 3 }), computeProfile(normal, { limit: 3 }))
    assert.deepEqual(knowledgeGraph(cached, { scope: 'all' }), knowledgeGraph(normal, { scope: 'all' }))
  } finally {
    Date.now = originalNow
  }
})

test('panel writes keep a regenerated cache consistent with its shared index', async (t) => {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const backend = createPanelBackend({ store: runtime.store, index: runtime.index, root,
    config: {}, synchronize: runtime.synchronize, getProfile: runtime.profile, getGraphRecords: runtime.graph })
  backend.update({ id: 'a', scope: 'project', projectKey: 'project-a', patch: { content: '面板更新的专用 DELTA 项目事实' } })
  backend.removeMemory({ id: 'g', scope: 'global' })
  assert.equal(search(runtime, 'DELTA').hits[0].record.id, 'a')
  assert.equal(search(runtime, '保留原文').hits.some((hit) => hit.record.id === 'g'), false)
  await new Promise(resolve => setTimeout(resolve, 450))
  const reopened = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  assert.equal(search(reopened, 'DELTA').hits[0].record.id, 'a')
  assert.equal(reopened.store.find('g', globalScope).status, 'deleted')
})

test('external project creation and authority-file removal are reflected while running', (t) => {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const other = new MemoryStore({ root, clock: () => fixedNow }).open()
  assert.ok(other.write({ scope: 'project', projectKey: 'project-c', kind: 'fact',
    content: '第三项目使用 THETA 编号', confidence: 0.9 }, { id: 'c' }).ok)
  assert.equal(runtime.synchronize(), true)
  assert.equal(search(runtime, 'THETA', 'project-c').hits[0].record.id, 'c')
  assert.equal(search(runtime, 'THETA', 'project-a').hits.length, 0)
  unlinkSync(join(root, 'projects', 'project-b', 'memories.jsonl'))
  assert.equal(runtime.synchronize(), true)
  assert.equal(search(runtime, 'secretB', 'project-b').hits.length, 0)
})

test('a future-dated preference is re-ranked when a cached store is reopened later', (t) => {
  const root = createFixture(t)
  let now = fixedNow
  const store = new MemoryStore({ root, clock: () => now }).open()
  const original = store.find('g', globalScope)
  store.append({ ...original, revision: original.revision + 1, updatedAt: fixedNow + 50_000 })
  const first = openMemoryRuntime({ root, clock: () => now })
  first.dispose()
  now += 100_000
  const reopened = openMemoryRuntime({ root, clock: () => now })
  t.after(() => reopened.dispose())
  assert.equal(reopened.metrics.cacheHit, true)
  assert.deepEqual(reopened.profile(10, now), deriveProfile(reopened.store.listAll(), { now, limit: 10 }))
})

test('a temporary filesystem error during scheduled cache refresh does not escape the timer', async (t) => {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  runtime.store.update('a', { content: '临时错误后的 KAPPA 记录' }, scopeA)
  const projects = join(root, 'projects'), moved = join(root, 'projects-moved')
  renameSync(projects, moved)
  writeFileSync(projects, 'temporarily not a directory')
  await new Promise(resolve => setTimeout(resolve, 400))
  unlinkSync(projects)
  renameSync(moved, projects)
  assert.equal(search(runtime, 'KAPPA').hits[0].record.id, 'a')
})

async function waitForCache(predicate) {
  const deadline = performance.now() + 45_000
  do {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  } while (performance.now() < deadline)
  assert.fail('background cache publication did not finish')
}

function startLargeChange(t) {
  const root = createFixture(t)
  const runtime = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => runtime.dispose())
  const batch = Array.from({ length: 8200 }, (_, i) => buildRecord({
    ...scopeA[0], kind: i===0 ? 'preference' : 'fact', content: 'CARGO fixture berth ' + i, confidence: .94,
  }, { id:'bulk-' + i, now: fixedNow }).record)
  assert.equal(runtime.store.appendBatch(batch).length, batch.length)
  return {root, runtime, cache: join(root,'derived-index-v1.bin')}
}

test('large scheduled cache rebuilds leave the host available and reopen with exact scopes, graph and profile', async t => {
  const {root, runtime, cache} = startLargeChange(t)
  const original = fs.statSync(cache, {bigint:true}).ino
  assert.equal(runtime.metrics.backgroundBuilds, 0)
  await waitForCache(() => runtime.metrics.backgroundBuilds === 1)
  assert.equal(runtime.metrics.backgroundWrites, 0)
  assert.equal(runtime.store.find('bulk-0',scopeA).content,'CARGO fixture berth 0')
  assert.equal(runtime.store.find('bulk-0',scopeB),undefined)
  assert.equal((await runtime.inspectIndex()).state,'ready')
  await waitForCache(() => runtime.metrics.backgroundWrites === 1)
  assert.notEqual(fs.statSync(cache, {bigint:true}).ino, original)
  const next = openMemoryRuntime({ root, clock: () => fixedNow })
  t.after(() => next.dispose())
  assert.equal(next.metrics.cacheHit, true)
  assert.equal(next.metrics.replayedRevisions, 0)
  assert.deepEqual(next.profile(10),runtime.profile(10))
  assert.equal(runtime.graph().records[0],runtime.store.find(runtime.graph().records[0].id,[...scopeA,...scopeB,...globalScope]))
  assert.deepEqual(next.graph().records.map(r => r.id),runtime.graph().records.map(r => r.id))
  assert.equal(next.store.find('bulk-8199',scopeA).content,'CARGO fixture berth 8199')
  assert.equal(next.store.find('bulk-8199',scopeB),undefined)
  assert.equal(next.index.size,runtime.index.size)
  assert.equal((await next.inspectIndex()).state,'ready')
})

test('an in-flight large cache cannot publish after forgetting, a second writer or disposal',async t=>{
  const {root,runtime,cache} = startLargeChange(t)
  assert.equal(runtime.metrics.backgroundBuilds,0)
  await waitForCache(()=>runtime.metrics.backgroundBuilds===1)
  assert.equal(runtime.metrics.backgroundWrites,0)
  const other=new MemoryStore({root,clock:()=>fixedNow}).open()
  assert.equal(other.purge('bulk-8199',scopeA),true)
  assert.equal(existsSync(cache),false)
  await waitForCache(()=>runtime.metrics.backgroundDiscards===1)
  assert.equal(existsSync(cache),false)
  assert.equal(runtime.metrics.backgroundWrites,0)
  runtime.synchronize()
  assert.equal(runtime.store.find('bulk-8199',scopeA),undefined)
  runtime.store.update('a',{content:'DELTA restored after deletion'},scopeA)
  await waitForCache(()=>runtime.metrics.backgroundBuilds===2)
  runtime.dispose()
  await waitForCache(()=>runtime.metrics.backgroundDiscards===2)
  assert.equal(existsSync(cache),false)
  assert.equal(runtime.metrics.backgroundWrites,0)
  assert.equal(fs.readdirSync(root).some(k=>k.includes('derived-index-v1.bin.')),false)
  const next=openMemoryRuntime({root,clock:()=>fixedNow})
  t.after(()=>next.dispose())
  assert.equal(next.store.find('bulk-8199',scopeA),undefined)
  assert.equal(next.store.find('a',scopeA).content,'DELTA restored after deletion')
})

test('a cancelled cache write releases its lock, leaves the old file intact and never quarantines corrupt authority',async t=>{
  const { buildBackgroundCache } = await import('../host/startup.js')
  const { fileStamp } = await import('../host/store.js')
  const root = createFixture(t), cache = join(root,'derived-index-v1.bin')
  openMemoryRuntime({root,clock:()=>fixedNow}).dispose()
  const original = readFileSync(cache), previous = fileStamp(cache)
  const {stamp} = JSON.parse(original.subarray(4,4+original.readUInt32BE(0)).toString('utf8'))
  const phase = new Int32Array(new SharedArrayBuffer(4))
  const params = {root,stamp,previous,phase,now:fixedNow}
  const writev = fs.writevSync
  const hook=t.mock.method(fs,'writevSync',function(fd,parts) {
    assert.equal(Atomics.load(phase,0),1)
    assert.equal(existsSync(join(root,'.write.lock')),true)
    const count=writev(fd,parts)
    Atomics.store(phase,0,2)
    return count
  })
  syncBuiltinESMExports()
  try { assert.equal(buildBackgroundCache(params),undefined) }
  finally { hook.mock.restore(); syncBuiltinESMExports() }
  assert.equal(hook.mock.callCount(),1)
  assert.equal(fileStamp(cache),previous)
  assert.deepEqual(readFileSync(cache),original)
  assert.equal(existsSync(join(root,'.write.lock')),false)
  assert.equal(fs.readdirSync(root).some(name=>name.endsWith('.tmp')), false)
  const authority=join(root,'global','memories.jsonl')
  fs.appendFileSync(authority,'{"truncated":\n')
  stamp.find(([scope])=>scope==='global')[1]=fileStamp(authority)
  const before=fs.readdirSync(root,{recursive:true}).sort()
  Atomics.store(phase,0,0)
  assert.throws(()=>buildBackgroundCache(params),/damaged authority/u)
  assert.deepEqual(fs.readdirSync(root,{recursive:true}).sort(),before)
  assert.equal(fileStamp(cache),previous)
})

// Four independently readable bodies per compressed block, in storage order.
function interleavedBodies(count) {
  const records = new Map()
  const pad = 'x'.repeat(32000)
  for (let i=0; i<count*4; i++) {
    const row = { id:String(i), revision:1, content:pad + i }
    rememberAuthority(row, JSON.stringify(row))
    records.set(row.id,row)
  }
  const packed = packRecords(new Map([['global',{records}]]), {slots:[]}, {records:[]})
  assert.equal(packed.records.blockOffsets.length,count+1)
  const view = unpackRecords(packed).scopes.get('global').records
  return (column, stride = 1) => {
    for (let i=0; i<count; i++) {
      const id = String(4*((i*stride)%count)+column)
      const row = view.get(id)
      assert.equal(row.content,pad+id)
      assert.equal(row.id,id)
      assert.equal(row.revision,1)
    }
  }
}

function countInflations(t) {
  let calls = 0
  const original = zlib.inflateRawSync
  const hook = t.mock.method(zlib,'inflateRawSync',(...args)=>{ calls++; return original(...args) })
  syncBuiltinESMExports()
  t.after(()=>{hook.mock.restore();syncBuiltinESMExports()})
  return ()=>calls
}

test('property: interleaved cached bodies preserve identity, reuse blocks and cool down after inactivity', async t => {
  const blocks = 89
  const read = interleavedBodies(blocks)
  const calls = countInflations(t)
  read(0)
  assert.equal(calls(),blocks)
  read(1,3)
  const warm = calls()
  assert.ok(warm>blocks && warm<blocks*1.5)
  read(2,17)
  assert.equal(calls(),warm)
  await new Promise(resolve=>setTimeout(resolve,1700))
  read(3,47)
  assert.ok(calls()>warm)
})

test('a large scattered scan evicts old blocks even while the reader is busy', t => {
  const read = interleavedBodies(541)
  const calls = countInflations(t)
  read(0)
  read(1,13)
  const second = calls()
  read(2,29)
  assert.ok(calls()>second)
  assert.ok(calls()-second<541/2)
})

test('host cold start publishes a large disposable cache only after search is live; a later open uses it', async t => {
  const root = createFixture(t)
  const file = join(root, 'projects/project-a/memories.jsonl')
  const cache = join(root, 'derived-index-v1.bin')
  const rows = Array.from({length: 8192}, (_, i) => JSON.stringify(buildRecord({
    ...scopeA[0], kind: 'fact', content: 'North quay marker ' + i, confidence: .94,
  }, {id: 'quay-' + i, now: fixedNow + i}).record))
  appendFileSync(file, rows.join('\n') + '\n')
  const open = () => openMemoryRuntime({root, clock: () => fixedNow + 9000, backgroundStartup: true})
  const first = open()
  t.after(() => first.dispose())
  assert.equal(first.metrics.cacheHit, false)
  assert.equal(existsSync(cache), false)
  assert.equal(first.store.find('quay-0',scopeA).content,'North quay marker 0')
  assert.equal(first.store.find('quay-0',scopeB), undefined)
  assert.equal(search(first, 'ALPHA').hits[0].record.id,'a')
  await waitForCache(() => first.metrics.backgroundWrites === 1)
  const next = open()
  t.after(() => next.dispose())
  assert.equal(next.metrics.cacheHit, true)
  assert.equal(next.metrics.backgroundBuilds, 0)
  assert.deepEqual(next.graph().records.map(r => r.id),first.graph().records.map(r => r.id))
  assert.deepEqual(next.profile(10),first.profile(10))
  assert.equal((await next.inspectIndex()).state, 'ready')
  assert.equal(next.store.find('quay-8191',scopeA).content,'North quay marker 8191')
})

test('an early host exit with an unbuilt large cache cannot publish a stale revision', async t => {
  const root = createFixture(t)
  const file = join(root,'projects/project-a/memories.jsonl')
  const cache = join(root,'derived-index-v1.bin')
  const rows = Array.from({length: 8192}, (_, i) => JSON.stringify(buildRecord({
    ...scopeA[0], kind: 'fact', content: 'Inlet mark ' + i, confidence: .94,
  }, {id: 'inlet-' + i, now: fixedNow}).record))
  appendFileSync(file, rows.join('\n') + '\n')
  const opts = {root, clock: () => fixedNow, backgroundStartup:true}
  const first = openMemoryRuntime(opts)
  first.dispose()
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(first.metrics.backgroundBuilds, 0)
  assert.equal(existsSync(cache), false)
  const second = openMemoryRuntime(opts)
  t.after(() => second.dispose())
  const other = new MemoryStore({root,clock:()=>fixedNow}).open()
  assert.equal(other.purge('inlet-77',scopeA),true)
  await waitForCache(() => second.metrics.backgroundWrites === 1)
  const third = openMemoryRuntime(opts)
  t.after(() => third.dispose())
  assert.equal(third.metrics.cacheHit, true)
  assert.equal(third.store.find('inlet-77',scopeA), undefined)
  assert.equal(third.store.find('inlet-78',scopeA).content, 'Inlet mark 78')
})

test('cold cache packing abandons its snapshot when a writer changes the authority between chunks',async t=>{
  const root=createFixture(t), cache=join(root,'derived-index-v1.bin')
  const file=join(root,'projects/project-a/memories.jsonl')
  const rows=Array.from({length:8500},(_,i)=>JSON.stringify(buildRecord({
    ...scopeA[0], kind:'fact',content:'Breakwater '+i,confidence:.94,
  },{id:'berth-'+i,now:fixedNow}).record))
  appendFileSync(file,rows.join('\n')+'\n')
  const runtime=openMemoryRuntime({root,backgroundStartup:true,clock:()=>fixedNow})
  t.after(()=>runtime.dispose())
  await waitForCache(()=>runtime.metrics.backgroundBuilds===1)
  assert.equal(existsSync(cache),false)
  const external=new MemoryStore({root,clock:()=>fixedNow}).open()
  assert.equal(external.purge('berth-323',scopeA),true)
  await waitForCache(()=>runtime.metrics.backgroundDiscards===1)
  assert.equal(existsSync(cache),false)
  runtime.synchronize()
  assert.equal(runtime.store.find('berth-323',scopeA),undefined)
  assert.equal(runtime.store.find('berth-324',scopeA).content,'Breakwater 324')
})

test('cold desktop opens a mid-size library before writing its first checkpoint', async t => {
  const root = createFixture(t)
  const file = join(root, 'projects/project-a/memories.jsonl')
  const rows = Array.from({length: 2048}, (_, i) => JSON.stringify(buildRecord({
    ...scopeA[0], kind: 'fact', content: 'Archive marker ' + i, confidence: .94,
  }, {id: 'archive-' + i, now: fixedNow + i}).record))
  appendFileSync(file, rows.join('\n') + '\n')
  const open = () => openMemoryRuntime({root, clock: () => fixedNow + 3000, backgroundStartup: true})
  const first = open()
  t.after(() => first.dispose())
  assert.equal(existsSync(join(root, 'derived-index-v1.bin')), false)
  assert.equal(search(first, 'ALPHA').hits[0].record.id, 'a')
  await waitForCache(() => first.metrics.backgroundWrites === 1)
  const next = open()
  t.after(() => next.dispose())
  assert.equal(next.metrics.cacheHit, true)
  assert.equal(next.store.find('archive-2047', scopeA).content, 'Archive marker 2047')
  assert.equal(next.store.find('archive-2047', scopeB), undefined)
})
