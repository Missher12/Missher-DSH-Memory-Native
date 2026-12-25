import { temporaryRoot } from './temporary-root.js'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { MemoryStore, readJsonl } from '../host/store.js'

const NOW = 1_700_000_000_000
const KEY = 'DSH-Memory-abc'

function makeStore(root, clock = () => NOW) {
  return new MemoryStore({ root, clock }).open()
}

function tempRoot(t) {
  const root = temporaryRoot(t, 'dsh-memory-test-')
  return root
}

function writeFact(store, overrides = {}) {
  return store.write({
    kind: 'fact',
    scope: 'project',
    projectKey: KEY,
    content: '该仓库使用 pnpm 并要求 Node 22 以上',
    tags: ['pnpm'],
    confidence: 0.9,
    importance: 0.7,
    ...overrides,
  })
}

test('write persists a record that a fresh store loads', (t) => {
  const root = tempRoot(t)
  const store = makeStore(root)
  const written = writeFact(store)
  assert.equal(written.ok, true)

  const reopened = makeStore(root)
  const records = reopened.list('project', KEY)
  assert.equal(records.length, 1)
  assert.equal(records[0].id, written.record.id)
  assert.equal(records[0].content, '该仓库使用 pnpm 并要求 Node 22 以上')
})

test('listAll returns every record even when a single cached project exceeds the argument limit', (t) => {
  const store = makeStore(tempRoot(t))
  assert.ok(store.write({ scope: 'global', kind: 'fact', content: '全局配置约定', confidence: .9 }, { id: 'global' }).ok)
  assert.ok(writeFact(store).ok)
  const state = store.snapshot().get(`project:${KEY}`)
  const count = 160_000
  state.records = new Map()
  for (let index = 0; index < count; index++) {
    const id = `memory-${index}`
    state.records.set(id, { id, status: 'active', updatedAt: NOW + index })
  }
  const all = store.listAll()
  assert.equal(all.length, count + 1)
  assert.equal(all[0].id, 'global')
  assert.equal(all[1].id, `memory-${count - 1}`)
  assert.equal(all.at(-1).id, 'memory-0')
})

test('update appends a revision and keeps only the latest', (t) => {
  const root = tempRoot(t)
  const store = makeStore(root)
  const written = writeFact(store)
  assert.equal(written.ok, true)

  const updated = store.update(written.record.id, { content: '该仓库使用 pnpm 并要求 Node 24 以上' }, [
    { scope: 'project', projectKey: KEY },
  ])
  assert.equal(updated.revision, 2)

  const reopened = makeStore(root)
  const records = reopened.list('project', KEY)
  assert.equal(records.length, 1)
  assert.equal(records[0].revision, 2)
  assert.equal(records[0].content, '该仓库使用 pnpm 并要求 Node 24 以上')

  const file = join(root, 'projects', KEY, 'memories.jsonl')
  assert.equal(readJsonl(file).lines, 2)
})

test('remove writes a tombstone that hides the record but survives reload', (t) => {
  const root = tempRoot(t)
  const store = makeStore(root)
  const written = writeFact(store)
  assert.equal(written.ok, true)

  const removed = store.remove(written.record.id, [{ scope: 'project', projectKey: KEY }])
  assert.equal(removed.status, 'deleted')
  assert.equal(removed.revision, 2)

  const reopened = makeStore(root)
  assert.equal(reopened.list('project', KEY).length, 0)
  assert.equal(reopened.list('project', KEY, { includeDeleted: true }).length, 1)
})

test('a stale writer merges changes from the current revision and cannot undo a forget', t => {
  const root = tempRoot(t)
  const editor = makeStore(root), other = makeStore(root)
  const { record } = writeFact(editor)
  const scopes = [{ scope: 'project', projectKey: KEY }]
  other.update(record.id, { tags: ['new-tag'] }, scopes)
  const edited = editor.update(record.id, { content: '更新后的部署规则使用 Node 24。' }, scopes)
  assert.deepEqual(edited.tags, ['new-tag'])
  other.remove(record.id, scopes)
  assert.equal(editor.update(record.id, { content: '一个忘记前打开的编辑框。' }, scopes), undefined)
  assert.throws(() => editor.append({ ...edited, revision: edited.revision + 3 }), /deleted|forgotten/u)
  assert.equal(makeStore(root).find(record.id, scopes).status, 'deleted')
})

test('compact rewrites one line per record', (t) => {
  const root = tempRoot(t)
  const store = makeStore(root)
  const first = writeFact(store)
  const second = writeFact(store, { content: '选择 JSONL 作为权威存储' })
  assert.equal(first.ok && second.ok, true)
  store.update(first.record.id, { importance: 0.9 }, [{ scope: 'project', projectKey: KEY }])
  store.update(second.record.id, { importance: 0.8 }, [{ scope: 'project', projectKey: KEY }])

  const file = join(root, 'projects', KEY, 'memories.jsonl')
  assert.equal(readJsonl(file).lines, 4)

  const kept = store.compact('project', KEY)
  assert.equal(kept, 2)
  assert.equal(readJsonl(file).lines, 2)

  const reopened = makeStore(root)
  assert.equal(reopened.list('project', KEY).length, 2)
})

test('global scope lives under global/', (t) => {
  const root = tempRoot(t)
  const store = makeStore(root)
  const written = store.write({ kind: 'preference', scope: 'global', content: '用户偏好中文回复', confidence: 0.9 })
  assert.equal(written.ok, true)
  assert.ok(readFileSync(join(root, 'global', 'memories.jsonl'), 'utf8').includes('用户偏好中文回复'))
})

test('corrupt lines are skipped instead of breaking the store', (t) => {
  const root = tempRoot(t)
  const store = makeStore(root)
  assert.equal(writeFact(store).ok, true)
  const file = join(root, 'projects', KEY, 'memories.jsonl')
  appendFileSync(file, 'not json\n{"id":"broken"}\n')

  const reopened = makeStore(root)
  assert.equal(reopened.list('project', KEY).length, 1)
  const stats = reopened.stats()
  assert.equal(stats[0].corrupt, 2)
})

test('records and the global scope stay separated', (t) => {
  const root = tempRoot(t)
  const store = makeStore(root)
  assert.equal(writeFact(store).ok, true)
  assert.equal(store.write({ kind: 'preference', scope: 'global', content: '用户偏好中文回复', confidence: 0.9 }).ok, true)

  assert.equal(store.list('project', KEY).length, 1)
  assert.equal(store.list('global', null).length, 1)
})

test('two store instances on the same root keep both writes', (t) => {
  const root = temporaryRoot(t, 'dsh-memory-store-')
  const first = new MemoryStore({ root }).open()
  const second = new MemoryStore({ root }).open()
  const a = first.write({ kind: 'fact', scope: 'project', projectKey: KEY, content: '第一个写入实例的记录' })
  const b = second.write({ kind: 'fact', scope: 'project', projectKey: KEY, content: '第二个写入实例的记录' })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  const reloaded = new MemoryStore({ root }).open()
  assert.equal(reloaded.list('project', KEY).length, 2)
})

test('compaction re-reads before rewriting and keeps concurrent appends', (t) => {
  const root = temporaryRoot(t, 'dsh-memory-store-')
  const first = new MemoryStore({ root }).open()
  const second = new MemoryStore({ root }).open()
  first.write({ kind: 'fact', scope: 'project', projectKey: KEY, content: '压缩之前的记录内容' })
  second.write({ kind: 'fact', scope: 'project', projectKey: KEY, content: '并发追加的记录内容' })
  first.compact('project', KEY)
  const reloaded = new MemoryStore({ root }).open()
  const contents = reloaded.list('project', KEY).map((record) => record.content)
  assert.equal(contents.length, 2)
  assert.ok(contents.includes('并发追加的记录内容'))
})

test('opening a newer schema version is refused while older versions migrate', (t) => {
  const root = temporaryRoot(t, 'dsh-memory-store-')
  writeFileSync(join(root, 'meta.json'), JSON.stringify({ schemaVersion: 99 }))
  assert.throws(() => new MemoryStore({ root }).open(), /newer than supported/u)
  writeFileSync(join(root, 'meta.json'), JSON.stringify({ schemaVersion: 1 }))
  const migrated = new MemoryStore({ root }).open()
  const meta = JSON.parse(readFileSync(join(root, 'meta.json'), 'utf8'))
  assert.equal(meta.schemaVersion, 2)
  assert.equal(migrated.listAll().length, 0)
})

test('corrupt lines are quarantined to a diagnostic file', (t) => {
  const root = temporaryRoot(t, 'dsh-memory-store-')
  const store = new MemoryStore({ root }).open()
  const file = join(root, 'projects', KEY, 'memories.jsonl')
  store.write({ kind: 'fact', scope: 'project', projectKey: KEY, content: '正常记录用于隔离测试' })
  appendFileSync(file, 'this is not json\n')
  const reloaded = new MemoryStore({ root }).open()
  assert.equal(reloaded.list('project', KEY).length, 1)
  const quarantine = join(root, 'corrupt-lines.jsonl')
  assert.ok(existsSync(quarantine))
  assert.match(readFileSync(quarantine, 'utf8'), /this is not json/u)
})

test('export, backup and import round-trip', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-store-'))
  const target = mkdtempSync(join(tmpdir(), 'dsh-memory-store-'))
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
  })
  const store = new MemoryStore({ root }).open()
  store.write({ kind: 'preference', scope: 'global', projectKey: null, content: '用户偏好导出导入测试' })
  store.write({ kind: 'fact', scope: 'project', projectKey: KEY, content: '项目事实用于导出测试' })
  const exported = store.exportData()
  assert.equal(exported.global.length, 1)
  assert.equal(exported.projects[KEY].length, 1)

  const backupPath = await store.backup()
  assert.ok(existsSync(backupPath))
  assert.match(readFileSync(join(backupPath, 'files', 'projects', KEY, 'memories.jsonl'), 'utf8'), /项目事实用于导出测试/u)

  const targetStore = new MemoryStore({ root: target }).open()
  const dry = targetStore.importData(exported, { dryRun: true })
  assert.equal(dry.imported, 2)
  assert.equal(targetStore.listAll().length, 0)
  const applied = targetStore.importData(exported)
  assert.equal(applied.imported, 2)
  assert.equal(targetStore.listAll().length, 2)
  const again = targetStore.importData(exported)
  assert.equal(again.imported, 0)
  assert.equal(again.skipped, 2)
})

test('history lists every revision and purge removes all of them', (t) => {
  const root = tempRoot(t)
  const store = makeStore(root)
  const created = writeFact(store).record
  const scopes = [{ scope: 'project', projectKey: KEY }]
  store.update(created.id, { content: '该仓库使用 pnpm 并要求 Node 22（修订二）' }, scopes)
  store.update(created.id, { content: '该仓库使用 pnpm 并要求 Node 24（修订三）' }, scopes)
  const history = store.history(created.id, scopes)
  assert.deepEqual(history.map((record) => record.revision), [3, 2, 1])
  assert.match(history[0].content, /Node 24/u)

  assert.equal(store.purge(created.id, scopes), true)
  assert.deepEqual(store.list('project', KEY, { includeDeleted: true }), [])
  assert.deepEqual(store.history(created.id, scopes), [])
  const raw = readJsonl(join(root, 'projects', KEY, 'memories.jsonl'))
  assert.equal(raw.records.length, 0)
})

test('targeted history includes an escaped legacy ID and excludes mentions by another record', t => {
  const root = tempRoot(t), store = makeStore(root)
  const scope = [{ scope: 'global', projectKey: null }]
  const id = 'mem_escaped'
  const first = store.write({ kind:'fact', scope:'global', content:'早期修订。' }, { id }).record
  const later = store.update(id, { content:'当前修订。' }, scope)
  store.write({ kind:'fact', scope:'global', content:'文本里提及 "mem_escaped" 的另一条记忆。' })
  const file = join(root,'global','memories.jsonl')
  const older = readFileSync(file,'utf8').replace('"id":"mem_escaped"','"\\u0069d":"mem_\\u0065scaped"')
  assert.match(older,/\\u0069d/u)
  writeFileSync(file,older + '\ncorrupt line\n')
  assert.deepEqual(makeStore(root).history(id,scope),[later,first])
})

test('property: loading ordered and mixed JSONL keeps the first highest revision and stable creation order', async () => {
  const {latestRevisions}=await import('../host/store.js')
  let seed=76219
  const pick=n=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n
  for(let round=0;round<192;round++){
    const rows=Array.from({length:1+pick(125)},(_,i)=>({
      id:'row-'+(round%4===0?i:pick(19)), revision:1+pick(6), marker:i,
      createdAt:round%4===0?i:round%4===1?42:pick(6)?pick(100):undefined,
    }))
    const expected=new Map()
    for(const row of rows) if(!expected.has(row.id)||expected.get(row.id).revision<row.revision)expected.set(row.id,row)
    const sorted=[...expected.values()].sort((a,b)=>(a.createdAt??0)-(b.createdAt??0))
    const live=latestRevisions(rows)
    assert.equal(live.length,sorted.length)
    for(const [i,r] of live.entries()) assert.equal(r,sorted[i])
  }
})
