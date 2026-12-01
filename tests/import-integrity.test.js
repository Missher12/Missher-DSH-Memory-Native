import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryStore } from '../host/store.js'
import { isValidProjectKey } from '../host/paths.js'
import { saveSource } from '../host/capture-journal.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-import-integrity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new MemoryStore({ root }).open()
  const row = store.write({ kind: 'fact', scope: 'global', content: '完整导入验证用的原有事实。', confidence: .9 }).record
  return { root, store, row }
}
const payload = records => ({ schemaVersion: 2, global: records, projects: {} })

test('invalid later import rows reject the entire input before any mutation', t => {
  const { root, store, row } = setup(t), file = join(root, 'global', 'memories.jsonl'), before = readFileSync(file)
  const valid = { ...row, id: 'mem_new_valid', content: '这条有效记录也必须等待整批校验。' }
  for (const invalid of [
    { ...row, id: 'mem_bad', kind: 'invented' },
    { ...row, id: 'mem_bad', revision: -1 },
    { ...row, id: '../outside' },
    { ...row, id: 'mem_bad', content: 42 },
    { ...row, id: 'mem_bad', confidence: 4 },
  ]) {
    assert.throws(() => store.importData(payload([valid, invalid])), /导入|记录/u)
    assert.deepEqual(readFileSync(file), before)
  }
})

test('future schemas and unsafe or contradictory scope containers cannot be imported', t => {
  const { root, store, row } = setup(t), file = join(root, 'global', 'memories.jsonl'), before = readFileSync(file)
  assert.throws(() => store.importData({ ...payload([row]), schemaVersion: 999 }), /版本/u)
  for (const key of ['.', '..', '__proto__']) {
    assert.equal(isValidProjectKey(key), false)
    assert.throws(() => store.importData({ schemaVersion: 2, global: [], projects: Object.fromEntries([[key, [{ ...row, scope: 'project', projectKey: key }]]]) }), /范围|项目/u)
  }
  assert.throws(() => store.importData(payload([{ ...row, scope: 'project', projectKey: 'other-project' }])), /范围/u)
  assert.deepEqual(readFileSync(file), before)
})

test('ordinary import cannot resurrect a locally deleted memory even with a higher revision', t => {
  const { store, row } = setup(t)
  store.remove(row.id, [{ scope: 'global' }])
  const incoming = payload([{ ...row, revision: 999 }])
  assert.equal(store.importData(incoming, { dryRun: true }).imported, 0)
  const result = store.importData(incoming)
  assert.equal(result.imported, 0); assert.equal(result.protectedDeleted, 1)
  assert.equal(store.find(row.id).status, 'deleted')
})

test('an old export cannot reimport a purged memory, including into a store open before the purge', t => {
  const {root,store,row}=setup(t)
  const observer=new MemoryStore({root}).open()
  const incoming=payload([{...row,revision:999},{...row,id:'mem_new_after_purge',content:'一条独立的有效新记录。'}])
  store.remove(row.id,[{scope:'global',projectKey:null}])
  assert.equal(store.purge(row.id,[{scope:'global',projectKey:null}]),true)
  const expected={imported:1,skipped:1,protectedDeleted:1}
  assert.deepEqual(observer.importData(incoming,{dryRun:true}),{...expected,dryRun:true})
  assert.deepEqual(observer.importData(incoming),{...expected,dryRun:false})
  const reopened=new MemoryStore({root}).open()
  assert.equal(reopened.find(row.id),undefined)
  assert.ok(reopened.find('mem_new_after_purge'))
})

test('import rechecks a forgotten original through both source IDs and legacy message anchors', t => {
  const { root, store, row } = setup(t)
  const scope = { scope: 'project', projectKey: 'archive-alpha' }
  const other = { scope: 'project', projectKey: 'archive-beta' }
  const text = '白榆封卷每天 04:27 执行。'
  const message = { sessionId: 'older-chat', messageId: 'user-archive-time', role: 'user', sourceKind: 'user' }
  const source = saveSource(root, { ...message, ...scope, text })
  const current = store.write({ ...scope, kind: 'fact', content: text, evidenceRole: 'user',
    sourceRefs: [{ ...message, sourceId: source.id }], confidence: .9 }).record
  const record = (fields, id, ref) => ({ ...row, ...fields, id, content: text, evidenceRole: 'user', sourceRefs: [ref] })
  const same = [record(scope, 'import_direct', { ...message, sourceId: source.id }), record(scope, 'import_legacy', message)]
  const independent = record(other, 'import_independent', { ...message, sessionId: 'separate-chat' })
  const incoming = { ...payload([]), projects: { [scope.projectKey]: same, [other.projectKey]: [independent] } }
  const observer = new MemoryStore({ root }).open()
  assert.equal(observer.importData(incoming, { dryRun: true }).imported, 3)
  assert.deepEqual(store.revokeSource(source.id, scope.projectKey).map(item => item.id), [current.id])
  const expected = { imported: 1, skipped: 2, protectedDeleted: 2 }
  assert.deepEqual(observer.importData(incoming, { dryRun: true }), { ...expected, dryRun: true })
  assert.deepEqual(observer.importData(incoming), { ...expected, dryRun: false })
  assert.equal(observer.find(independent.id, [other]).content, text)
  assert.ok(same.every(item => observer.find(item.id, [scope]) === undefined))
})
