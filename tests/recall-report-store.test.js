import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { exportToObsidian } from '../host/obsidian.js'
import { createRecallReportStore } from '../host/recall-reports.js'
import { createPanelBackend } from '../host/remote.js'
import { MemoryStore } from '../host/store.js'
import { openMemoryRuntime } from '../host/startup.js'
import { canReadSource, saveSource } from '../host/capture-journal.js'
import { grantSourceRecall, SourcePassageIndex } from '../host/source-passages.js'

const PROFILE = 'a'.repeat(64)
const PROJECT = 'b'.repeat(64)
const SOURCE_A = 'src_0123456789abcdef01234567'
const SOURCE_B = 'src_abcdef0123456789abcdef01'

function report(query, id, sourceId, outcome = 'completed') {
  return {
    at: 10, projectKey: PROJECT, turnKey: `id:${query}`, outcome, total: 1,
    questions: [{ query, hits: [{ id, revision: 1, sourceRefs: [{ sourceId, excerpt: `原文 ${query}` }] }],
      injected: [{ id, revision: 1, sourceRefs: [{ sourceId, excerpt: `原文 ${query}` }], text: `注入 ${query}` }],
      notInjected: [], answerCoverage: 'covered', answerExcerpt: `答案 ${query}` }],
  }
}

function rootFor(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'memory-recall-reports-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('property: only the matching profile, project and session can read a report, even after a forget', t => {
  const root = rootFor(t)
  const alternate = 'c'.repeat(64)
  const writer = createRecallReportStore(root, PROFILE)
  const sessions = Array.from({ length: 12 }, (_, index) => ({
    id: 'property-session-' + index, project: index % 2 === 0 ? PROJECT : alternate,
    source: index % 3 === 0 ? SOURCE_A : SOURCE_B,
    memory: 'mem_property_' + index,
    contextUsage: { at: 1_700_000_000_000 + index, tokens: 24 + index, items: 1, budget: 360 },
  }))
  for (const row of sessions) {
    assert.equal(writer.write(row.id, row.project, { ...report(row.id, row.memory, row.source), projectKey: row.project,
      contextUsage: row.contextUsage }), true)
  }
  const local = createRecallReportStore(root, PROFILE)
  const foreign = createRecallReportStore(root, 'd'.repeat(64))
  function checkReaders(forgotten = false) {
    for (const row of sessions) for (const reader of [local, foreign]) for (const project of [PROJECT, alternate]) {
      const actual = reader.get(row.id, project)
      const readable = reader === local && project === row.project && !(forgotten && row.source === SOURCE_A)
      assert.equal(actual?.questions[0].hits[0].id ?? null, readable ? row.memory : null)
      assert.deepEqual(actual?.contextUsage ?? null, readable ? row.contextUsage : null)
    }
    assert.equal(local.get('property-session-missing', PROJECT), null)
  }
  checkReaders()
  writer.invalidateReferences({ sourceIds: [SOURCE_A] })
  checkReaders(true)
})

test('property: standalone usage stays within its session, project and profile, and cannot revive after a newer detail', t => {
  const root = rootFor(t)
  const alternate = 'c'.repeat(64)
  const writer = createRecallReportStore(root, PROFILE)
  const local = createRecallReportStore(root, PROFILE)
  const foreign = createRecallReportStore(root, 'd'.repeat(64))
  const sessions = ['ordinary-local', 'ordinary-alternate']
  const projects = [PROJECT, alternate]
  const samples = [{ at: 10, tokens: 0, items: 0, budget: 360 }, { at: 10, tokens: 42, items: 1, budget: 360 }]
  for (const [index, session] of sessions.entries()) assert.ok(writer.writeContextUsage(session, projects[index], samples[index]))
  for (const [index, session] of sessions.entries()) for (const reader of [local, foreign]) for (const project of projects) {
    assert.deepEqual(reader.getContextUsage(session, project), reader === local && project === projects[index] ? samples[index] : null)
  }
  const detail = { ...report('new-detail', 'mem_new', SOURCE_A), contextUsage: samples[1] }
  assert.ok(writer.write(sessions[0], PROJECT, detail))
  assert.equal(local.getContextUsage(sessions[0], PROJECT), null)
  assert.deepEqual(local.get(sessions[0], PROJECT).contextUsage, samples[1])
  writer.invalidateReferences({ sourceIds: [SOURCE_A] })
  assert.equal(local.getContextUsage(sessions[0], PROJECT), null)
  assert.deepEqual(local.getContextUsage(sessions[1], alternate), samples[1])
})

test('per-session report writes are private, replace atomically, and reject pending reports', t => {
  const root = rootFor(t)
  const store = createRecallReportStore(root, PROFILE)
  const first = report('alpha', 'mem_alpha', SOURCE_A)
  store.write('private-session-a', PROJECT, first)
  const reportsDir = join(root, 'recall-reports')
  const files = fs.readdirSync(reportsDir)
  const reportFiles = files.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))
  assert.equal(reportFiles.length, 1)
  assert.equal(files.some(name => name.includes('private-session-a')), false)
  const directoryStat = fs.statSync(reportsDir)
  const reportStat = fs.statSync(join(reportsDir, reportFiles[0]))
  assert.ok(directoryStat.isDirectory() && reportStat.isFile())
  // Windows inherits ACLs from the profile directory rather than POSIX modes.
  if (process.platform !== 'win32') {
    assert.equal(directoryStat.mode & 0o777, 0o700)
    assert.equal(reportStat.mode & 0o777, 0o600)
  }
  assert.deepEqual(store.get('private-session-a', PROJECT), first)
  assert.equal(store.get('private-session-a', 'c'.repeat(64)), null)
  assert.equal(createRecallReportStore(root, 'd'.repeat(64)).get('private-session-a', PROJECT), null)

  const write = fs.writeSync
  let injected = 0
  fs.writeSync = (fd, data, ...args) => {
    if (String(data).includes('replacement')) {
      injected++
      throw Object.assign(new Error('simulated interrupted report replacement'), { code: 'EIO' })
    }
    return write(fd, data, ...args)
  }
  syncBuiltinESMExports()
  try {
    assert.throws(() => store.write('private-session-a', PROJECT, report('replacement', 'mem_replacement', SOURCE_A)), /interrupted/u)
  } finally {
    fs.writeSync = write
    syncBuiltinESMExports()
  }
  assert.equal(injected, 1)
  assert.deepEqual(store.get('private-session-a', PROJECT), first)
  assert.throws(() => store.write('private-session-a', PROJECT, { ...first, outcome: 'pending' }), /finalized/u)
  assert.deepEqual(createRecallReportStore(root, PROFILE).get('private-session-a', PROJECT), first)
})

test('forget tombstones references, removes only affected reports, and blocks late writes after restart', t => {
  const root = rootFor(t)
  const store = createRecallReportStore(root, PROFILE)
  store.write('session-a', PROJECT, report('alpha', 'mem_alpha', SOURCE_A))
  store.write('session-b', PROJECT, report('beta', 'mem_beta', SOURCE_B))
  store.write('session-c', PROJECT, report('gamma', 'mem_gamma', SOURCE_A))

  store.invalidateReferences({ recordIds: ['mem_alpha'] })
  assert.equal(store.get('session-a', PROJECT), null)
  assert.ok(store.get('session-b', PROJECT))
  assert.ok(store.get('session-c', PROJECT))
  assert.equal(store.write('session-a', PROJECT, report('late alpha', 'mem_alpha', SOURCE_A)), false)
  assert.equal(createRecallReportStore(root, PROFILE).get('session-a', PROJECT), null)

  store.invalidateReferences({ sourceIds: [SOURCE_A] })
  assert.equal(store.get('session-c', PROJECT), null)
  assert.ok(store.get('session-b', PROJECT))
})

test('cached reports in another instance and leftover files obey the persisted forget ledger', t => {
  const root = rootFor(t)
  const writer = createRecallReportStore(root, PROFILE)
  const reader = createRecallReportStore(root, PROFILE)
  const oldReport = report('source fact', 'mem_source', SOURCE_A)
  writer.write('session-stale', PROJECT, oldReport)
  assert.deepEqual(reader.get('session-stale', PROJECT), oldReport)

  writer.invalidateReferences({ sourceIds: [SOURCE_A] })
  assert.equal(reader.get('session-stale', PROJECT), null, 'a changed ledger invalidates another instance cache')

  const key = createHash('sha256').update('session-stale').digest('hex')
  fs.writeFileSync(join(root, 'recall-reports', `${key}.json`), JSON.stringify({
    version: 1, sessionKey: key, profileIdentity: PROFILE, projectKey: PROJECT, report: oldReport,
  }), { mode: 0o600 })
  assert.equal(createRecallReportStore(root, PROFILE).get('session-stale', PROJECT), null,
    'a report left behind after a crash cannot override a persisted forget')
})

test('a session cache notices a report created or replaced by another process', t => {
  const root = rootFor(t)
  const writer = createRecallReportStore(root, PROFILE)
  const reader = createRecallReportStore(root, PROFILE)
  assert.equal(reader.get('shared-session', PROJECT), null)

  const first = report('first report', 'mem_first', SOURCE_A)
  writer.write('shared-session', PROJECT, first)
  assert.deepEqual(reader.get('shared-session', PROJECT), first,
    'a cached miss must be refreshed after another process writes this session')

  const replacement = report('second report', 'mem_second', SOURCE_B)
  writer.write('shared-session', PROJECT, replacement)
  assert.deepEqual(reader.get('shared-session', PROJECT), replacement,
    'the latest report for a session must replace the reader process cache')
  const recent = reader.listRecent(PROJECT)
  assert.equal(recent.length, 1)
  assert.deepEqual(recent[0].report, replacement)
  assert.equal(recent[0].sessionKey, createHash('sha256').update('shared-session').digest('hex'))
})

test('receipt publication keeps the durable body and fences out the old directory before publishing', t => {
  const root = rootFor(t), dir = join(root, 'recall-reports')
  const store = createRecallReportStore(root, PROFILE)
  store.write('stable', PROJECT, report('stable', 'mem_stable', SOURCE_A))
  const events = []
  const { fsyncSync, renameSync } = fs
  fs.fsyncSync = fd => {
    events.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file')
    return fsyncSync(fd)
  }
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('sessions-index.json')) events.push('index')
    if (/[a-f0-9]{64}\.json$/u.test(String(to))) {
      assert.equal(fs.existsSync(join(dir, 'sessions-index.json')), false)
      events.push('body')
    }
    return renameSync(from, to)
  }
  syncBuiltinESMExports()
  try { store.write('next', PROJECT, report('next', 'mem_next', SOURCE_B)) }
  finally { Object.assign(fs, { fsyncSync, renameSync }); syncBuiltinESMExports() }
  assert.deepEqual(events, ['directory', 'file', 'body', 'directory', 'index'])
  assert.equal(createRecallReportStore(root, PROFILE).listRecent(PROJECT).length, 2)
})

test('property: every interrupted receipt fence preserves committed reports and permits recovery', t => {
  for (const failure of [1, 2, 3]) {
    const root = rootFor(t), writer = createRecallReportStore(root, PROFILE)
    const stable = report('stable', 'mem_stable', SOURCE_A)
    writer.write('stable', PROJECT, stable)
    const original = fs.fsyncSync
    let step = 0
    fs.fsyncSync = fd => {
      if (++step === failure) throw Object.assign(new Error('fence interrupted'), { code: 'EIO' })
      return original(fd)
    }
    syncBuiltinESMExports()
    const next = report('new', 'mem_next', SOURCE_B)
    try { assert.throws(() => writer.write('new', PROJECT, next), /fence interrupted/u) }
    finally { fs.fsyncSync = original; syncBuiltinESMExports() }
    const reopened = createRecallReportStore(root, PROFILE)
    assert.deepEqual(reopened.get('stable', PROJECT), stable)
    assert.deepEqual(reopened.get('new', PROJECT), failure === 3 ? next : null)
    assert.equal(reopened.listRecent(PROJECT).length, failure === 3 ? 2 : 1)
    reopened.write('new', PROJECT, next)
    assert.equal(reopened.listRecent(PROJECT).length, 2)
    reopened.invalidateReferences({ recordIds: ['mem_next'] })
    assert.deepEqual(createRecallReportStore(root, PROFILE).listRecent(PROJECT).map(r => r.report), [stable])
  }
})

test('a parseable but torn session list is rebuilt without discarding live bodies', t => {
  const root = rootFor(t), index = join(root, 'recall-reports', 'sessions-index.json')
  const writer = createRecallReportStore(root, PROFILE)
  for (let i = 1; i <= 3; i++) writer.write('s' + i, PROJECT, { ...report('q' + i, 'mem_' + i, SOURCE_A), at: i })
  const saved = JSON.parse(fs.readFileSync(index))
  saved.sessions.splice(1, 1)
  fs.writeFileSync(index, JSON.stringify(saved))
  assert.deepEqual(createRecallReportStore(root, PROFILE).listRecent(PROJECT).map(r => r.report.at), [3, 2, 1])
})

test('a report remains listable after its session-index write is interrupted', t => {
  const root = rootFor(t)
  const writer = createRecallReportStore(root, PROFILE)
  for (let i = 0; i < 8; i += 1) {
    writer.write(`existing-${i}`, PROJECT, { ...report(`existing ${i}`, `mem_existing_${i}`, SOURCE_A), at: i + 1 })
  }
  const final = { ...report('interrupted report', 'mem_interrupted', SOURCE_B), at: 100 }
  const pending = { ...final, outcome: 'pending', questions: [{ ...final.questions[0], answerCoverage: 'pending', answerExcerpt: null }] }
  const key = createHash('sha256').update('interrupted-session').digest('hex')
  const originalWrite = fs.writeSync
  let injected = 0
  fs.writeSync = (fd, data, ...args) => {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
    if (injected === 0 && text.includes(`\"sessions\":[{\"sessionKey\":\"${key}\"`)) {
      injected += 1
      throw Object.assign(new Error('simulated session index interruption'), { code: 'EIO' })
    }
    return originalWrite(fd, data, ...args)
  }
  syncBuiltinESMExports()
  try {
    assert.throws(() => writer.writePending('interrupted-session', PROJECT, pending), /session index interruption/u)
  } finally {
    fs.writeSync = originalWrite
    syncBuiltinESMExports()
  }
  assert.equal(injected, 1)

  const recovered = createRecallReportStore(root, PROFILE)
  assert.deepEqual(recovered.get('interrupted-session', PROJECT), pending,
    'the durable body remains readable while the derived index is stale')
  assert.deepEqual(recovered.listRecent(PROJECT, 1, 0).map(item => item.report), [pending],
    'the dirty index is rebuilt from durable bodies once')

  const originalRead = fs.readFileSync
  let reads = 0
  fs.readFileSync = (...args) => { reads += 1; return originalRead(...args) }
  syncBuiltinESMExports()
  try {
    assert.equal(recovered.listRecent(PROJECT, 1, 1).length, 1)
    assert.equal(reads, 2, 'a normal paged refresh reads the index and only the requested report')
  } finally {
    fs.readFileSync = originalRead
    syncBuiltinESMExports()
  }

  assert.equal(recovered.write('interrupted-session', PROJECT, final), true,
    'pending and final reports share the same durable index update path')
  assert.deepEqual(recovered.listRecent(PROJECT, 1, 0).map(item => item.report), [final])
})

test('a writer repairs a concurrent dirty index before adding its own session', t => {
  const root = rootFor(t)
  const writerA = createRecallReportStore(root, PROFILE)
  const writerB = createRecallReportStore(root, PROFILE)
  writerA.write('existing-before-interleave', PROJECT, { ...report('existing', 'mem_existing', SOURCE_A), at: 10 })
  const second = { ...report('second writer', 'mem_second_writer', SOURCE_B), at: 200 }
  const secondKey = createHash('sha256').update('second-writer-session').digest('hex')
  const originalOpen = fs.openSync
  const originalWrite = fs.writeSync
  let interleaved = false
  let failedIndexWrite = false
  fs.writeSync = (fd, data, ...args) => {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
    if (!failedIndexWrite && text.includes(`\"sessions\":[{\"sessionKey\":\"${secondKey}\"`)) {
      failedIndexWrite = true
      throw Object.assign(new Error('simulated concurrent session index interruption'), { code: 'EIO' })
    }
    return originalWrite(fd, data, ...args)
  }
  fs.openSync = (file, ...args) => {
    if (!interleaved && String(file).endsWith('.reports.lock')) {
      interleaved = true
      assert.throws(() => writerB.write('second-writer-session', PROJECT, second), /concurrent session index interruption/u)
    }
    return originalOpen(file, ...args)
  }
  syncBuiltinESMExports()
  try {
    assert.equal(writerA.write('first-writer-session', PROJECT,
      { ...report('first writer', 'mem_first_writer', SOURCE_A), at: 100 }), true)
  } finally {
    fs.openSync = originalOpen
    fs.writeSync = originalWrite
    syncBuiltinESMExports()
  }
  assert.equal(interleaved, true)
  assert.equal(failedIndexWrite, true)

  const listed = createRecallReportStore(root, PROFILE).listRecent(PROJECT, 10)
  const sessions = new Set(listed.map(item => item.sessionKey))
  assert.ok(sessions.has(createHash('sha256').update('first-writer-session').digest('hex')))
  assert.ok(sessions.has(secondKey), 'the second writer stays visible after the first writer completes')
  assert.ok(sessions.has(createHash('sha256').update('existing-before-interleave').digest('hex')))
})

test('pending reports are visible but require the host stop event before an answer is marked observed', t => {
  const root = rootFor(t)
  const store = createRecallReportStore(root, PROFILE)
  const pending = { ...report('question pending', 'mem_pending', SOURCE_A), outcome: 'pending',
    questions: [{ ...report('question pending', 'mem_pending', SOURCE_A).questions[0],
      answerCoverage: 'pending', answerExcerpt: null }] }
  assert.equal(store.writePending('pending-session', PROJECT, pending), true)
  assert.deepEqual(store.get('pending-session', PROJECT), pending)
  assert.throws(() => store.write('pending-session', PROJECT, pending), /finalized/u)
})

test('legacy profiles build the recent-session index once and pages retain independent project history', t => {
  const root = rootFor(t)
  const directory = join(root, 'recall-reports')
  fs.mkdirSync(directory, { recursive: true })
  const sessionA1 = createHash('sha256').update('legacy-a1').digest('hex')
  const sessionA2 = createHash('sha256').update('legacy-a2').digest('hex')
  const sessionB = createHash('sha256').update('legacy-b').digest('hex')
  for (const [sessionKey, projectKey, query] of [[sessionA1, PROJECT, 'old A one'], [sessionA2, PROJECT, 'old A two'],
    [sessionB, 'c'.repeat(64), 'old B']]) {
    const legacy = { version: 1, sessionKey, profileIdentity: PROFILE, projectKey,
      report: { ...report(query, `mem_${query.replaceAll(' ', '_')}`, SOURCE_A), projectKey } }
    fs.writeFileSync(join(directory, `${sessionKey}.json`), JSON.stringify(legacy), { mode: 0o600 })
  }
  const store = createRecallReportStore(root, PROFILE)
  assert.equal(store.listRecent(PROJECT, 1, 0).length, 1)
  assert.equal(store.listRecent(PROJECT, 1, 1).length, 1)
  assert.equal(store.listRecent('c'.repeat(64), 5).length, 1)
})

test('missing and corrupt report reads are memoized, and uncertain files are removed on forget', t => {
  const root = rootFor(t)
  const store = createRecallReportStore(root, PROFILE)
  const originalRead = fs.readFileSync
  let reads = 0
  fs.readFileSync = (...args) => { reads++; return originalRead(...args) }
  syncBuiltinESMExports()
  try {
    assert.equal(store.get('missing-session', PROJECT), null)
    assert.equal(store.get('missing-session', PROJECT), null)
    assert.equal(reads, 1)
  } finally {
    fs.readFileSync = originalRead
    syncBuiltinESMExports()
  }

  store.write('corrupt-session', PROJECT, report('corrupt', 'mem_corrupt', SOURCE_A))
  const file = join(root, 'recall-reports', fs.readdirSync(join(root, 'recall-reports')).find(name => /^[a-f0-9]{64}\.json$/u.test(name)))
  fs.writeFileSync(file, '{broken', { mode: 0o600 })
  const reader = createRecallReportStore(root, PROFILE)
  assert.equal(reader.get('corrupt-session', PROJECT), null)
  assert.equal(reader.get('corrupt-session', PROJECT), null)
  reader.invalidateReferences({ recordIds: ['mem_corrupt'] })
  assert.equal(fs.existsSync(file), false)

  const key = createHash('sha256').update('malformed-session').digest('hex')
  fs.writeFileSync(join(root, 'recall-reports', `${key}.json`), JSON.stringify({
    version: 1, sessionKey: key, profileIdentity: PROFILE, projectKey: PROJECT,
    report: { ...report('malformed', 'mem_malformed', SOURCE_A), questions: [{
      query: 'malformed', hits: {}, injected: [null], notInjected: [], answerCoverage: 'covered', answerExcerpt: null,
    }] },
  }), { mode: 0o600 })
  assert.equal(createRecallReportStore(root, PROFILE).get('malformed-session', PROJECT), null)
})

test('session reports stay out of JSON export, Obsidian export, and complete backups', async t => {
  const root = rootFor(t)
  const memories = new MemoryStore({ root }).open()
  memories.write({ id: 'mem_export_fixture', kind: 'fact', scope: 'project', projectKey: PROJECT,
    content: '日常记忆内容保留在现有迁移路径。', confidence: .9 })
  const marker = 'session-only report question 7d5a'
  createRecallReportStore(root, PROFILE).write('export-session', PROJECT, report(marker, 'mem_export_fixture', SOURCE_A))

  assert.doesNotMatch(JSON.stringify(memories.exportData()), /session-only report question/u)
  const vault = join(root, 'vault')
  fs.mkdirSync(vault, { recursive: true })
  const obsidian = exportToObsidian({ store: memories, vaultPath: vault, folder: 'DSH Memory' })
  const notes = fs.readdirSync(obsidian.dir).filter(name => name.endsWith('.md'))
    .map(name => fs.readFileSync(join(obsidian.dir, name), 'utf8')).join('\n')
  assert.doesNotMatch(notes, /session-only report question/u)

  const backup = await memories.backup()
  const manifest = JSON.parse(fs.readFileSync(join(backup, 'manifest.json'), 'utf8'))
  assert.equal(manifest.files.some(file => file.path.startsWith('recall-reports/')), false)
  const backupText = manifest.files.map(file => fs.readFileSync(join(backup, 'files', file.path), 'utf8')).join('\n')
  assert.doesNotMatch(backupText, /session-only report question/u)
})

test('bulk deletion invalidates reports tied to the revoked source and leaves other sources readable cold', t => {
  const root = rootFor(t)
  const memories = new MemoryStore({ root }).open()
  const reports = createRecallReportStore(root, PROFILE)
  for (const [id, sourceId] of [['mem_delete_a', SOURCE_A], ['mem_same_source', SOURCE_A], ['mem_unrelated', SOURCE_B]]) {
    memories.write({ id, kind: 'fact', scope: 'project', projectKey: PROJECT, sourceRefs: [{ sourceId }], content: `证据 ${id}`, confidence: .9 })
  }
  reports.write('session-a', PROJECT, report('alpha', 'mem_delete_a', SOURCE_A))
  reports.write('session-same-source', PROJECT, report('same source', 'mem_same_source', SOURCE_A))
  reports.write('session-b', PROJECT, report('beta', 'mem_unrelated', SOURCE_B))
  memories.setLifecycle({ onRecallRevoke: targets => reports.invalidateReferences(targets) })
  const backend = createPanelBackend({ root, store: memories, index: { upsert() {}, remove() {} }, config: {} })

  const result = backend.bulkAction({ action: 'delete', ids: ['mem_delete_a'], scope: 'project', projectKey: PROJECT })
  assert.deepEqual(result.updated, ['mem_delete_a'])
  const cold = createRecallReportStore(root, PROFILE)
  assert.equal(cold.get('session-a', PROJECT), null)
  assert.equal(cold.get('session-same-source', PROJECT), null)
  assert.ok(cold.get('session-b', PROJECT))
})

test('a rejected atomic batch leaves the revision, source grant and recall report intact', t => {
  const root = rootFor(t)
  const memories = new MemoryStore({ root }).open()
  const reports = createRecallReportStore(root, PROFILE)
  memories.write({ id: 'mem_rollback', kind: 'fact', scope: 'project', projectKey: PROJECT,
    sourceRefs: [{ sourceId: SOURCE_A }], content: '可恢复的记忆事实。', confidence: .9 })
  reports.write('session-rollback', PROJECT, report('rollback', 'mem_rollback', SOURCE_A))
  memories.setLifecycle({ onRecallRevoke: targets => reports.invalidateReferences(targets) })
  const backend = createPanelBackend({ root, store: memories, index: { upsert() {}, remove() {} }, config: {} })

  const result = backend.bulkAction({ action: 'delete', ids: ['mem_rollback', 'missing'], scope: 'project', projectKey: PROJECT })
  assert.equal(result.rolledBack, true)
  const current = memories.find('mem_rollback', [{ scope: 'project', projectKey: PROJECT }])
  assert.equal(current.status, 'active')
  assert.equal(current.revision, 1)
  assert.equal(canReadSource(root, SOURCE_A), true)
  assert.ok(createRecallReportStore(root, PROFILE).get('session-rollback', PROJECT))
})

test('an atomic delete that cannot commit to disk leaves its evidence readable', t => {
  const root = rootFor(t)
  const memories = new MemoryStore({ root }).open()
  const reports = createRecallReportStore(root, PROFILE)
  const { record } = memories.write({ kind: 'fact', scope: 'project', projectKey: PROJECT,
    sourceRefs: [{ sourceId: SOURCE_A }], content: '写入失败仍要保留原文依据。', confidence: .9 })
  reports.write('session-io', PROJECT, report('io-error', record.id, SOURCE_A))
  memories.setLifecycle({ onRecallRevoke: targets => reports.invalidateReferences(targets) })
  const backend = createPanelBackend({ root, store: memories, index: { upsert() {}, remove() {} }, config: {} })
  const authority = join(root, 'projects', PROJECT, 'memories.jsonl')
  const open = fs.openSync
  fs.openSync = (path, flags, ...args) => {
    if (path === authority && flags === 'a+') throw Object.assign(new Error('test disk is full'), { code: 'ENOSPC' })
    return open(path, flags, ...args)
  }
  syncBuiltinESMExports()
  try {
    const result = backend.bulkAction({ action: 'delete', ids: [record.id], scope: 'project', projectKey: PROJECT })
    assert.equal(result.rolledBack, true)
    assert.equal(result.updatedCount, 0)
  } finally { fs.openSync = open; syncBuiltinESMExports() }
  assert.equal(memories.find(record.id, [{ scope: 'project', projectKey: PROJECT }]).revision, 1)
  assert.equal(canReadSource(root, SOURCE_A), true)
  assert.ok(createRecallReportStore(root, PROFILE).get('session-io', PROJECT))
})

function forgetFixture(t) {
  const root = rootFor(t)
  const store = new MemoryStore({ root }).open()
  const reports = createRecallReportStore(root, PROFILE)
  store.setLifecycle({ onRecallRevoke: targets => reports.invalidateReferences(targets) })
  const add = (name, text) => {
    const source = saveSource(root, { sessionId: name, messageId: name, text, projectKey: PROJECT, role: 'user', sourceKind: 'user' })
    assert.equal(grantSourceRecall(root, { ...source, text }, PROJECT), true)
    const { record } = store.write({ kind: 'fact', scope: 'project', projectKey: PROJECT, content: text,
      sourceRefs: [{ sourceId: source.id }], confidence: .9 })
    reports.write(name, PROJECT, report(name, record.id, source.id))
    return { name, id: record.id, sourceId: source.id, text }
  }
  const a = add('alpha', '晨弧备份定在周四清晨。')
  const b = add('beta', '松雾部署前先执行预检。')
  const passages = new SourcePassageIndex(root)
  const present = (entry, index = passages) => index.search(entry.text, { projectKey: PROJECT })
    .some(hit => hit.record.sourceRefs[0].sourceId === entry.sourceId)
  const target = { scope: 'project', projectKey: PROJECT }
  const panel = createPanelBackend({ root, store, index: { upsert() {}, remove() {} }, config: {} })
  const authority = join(root, 'projects', PROJECT, 'memories.jsonl')
  return { root, store, reports, a, b, present, passages, target, panel, authority }
}

test('a rejected single delete preserves its record, original passage and cached report', t => {
  const { root, a, target, panel, authority, present, reports } = forgetFixture(t)
  assert.equal(present(a), true)
  assert.ok(reports.get(a.name, PROJECT))
  const open = fs.openSync
  fs.openSync = (path, flags, ...args) => {
    if (path === authority && flags === 'a+') throw Object.assign(new Error('authority write unavailable'), { code: 'EIO' })
    return open(path, flags, ...args)
  }
  syncBuiltinESMExports()
  try { assert.throws(() => panel.removeMemory({ ...target, id: a.id }), /authority write unavailable/u) }
  finally { fs.openSync = open; syncBuiltinESMExports() }
  assert.equal(new MemoryStore({ root }).open().find(a.id, [target]).status, 'active')
  assert.equal(present(a, new SourcePassageIndex(root)), true)
  assert.ok(createRecallReportStore(root, PROFILE).get(a.name, PROJECT))
})

test('a batch with committed records conceals evidence until an interrupted revocation can be retried', async t => {
  const { root, store, a, b, target, panel, present, reports } = forgetFixture(t)
  const batch = { ...target, ids: [a.id], action: 'delete' }
  assert.equal(present(a), true)
  assert.ok(reports.get(a.name, PROJECT))
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    if (to.endsWith(`${a.sourceId}.recall-blocked`)) throw Object.assign(new Error('revocation write unavailable'), { code: 'EIO' })
    return rename(from, to)
  }
  syncBuiltinESMExports()
  try {
    const result = panel.bulkAction(batch)
    assert.equal(result.failedCount, 1)
    assert.equal(result.rolledBack, false)
    assert.equal(store.find(a.id, [target]).status, 'deleted')
    assert.equal(present(a, new SourcePassageIndex(root)), false)
    assert.equal(reports.get(a.name, PROJECT), null)
    assert.equal(createRecallReportStore(root, PROFILE).get(a.name, PROJECT), null)
    assert.equal(present(b), true)
    assert.ok(reports.get(b.name, PROJECT))
    await assert.rejects(store.backup(), /恢复/u)
  } finally { fs.renameSync = rename; syncBuiltinESMExports() }
  assert.deepEqual(panel.bulkAction(batch).updated, [a.id])
  assert.equal(reports.get(a.name, PROJECT), null)
  assert.equal(canReadSource(root, a.sourceId), false)
  assert.ok(reports.get(b.name, PROJECT))
})

for (const phase of ['partial authority append', 'before revocation']) {
  test(`reopening after process exit during ${phase} restores a consistent batch`, t => {
    const { root, a, b, authority, target, present } = forgetFixture(t)
    openMemoryRuntime({ root }).dispose()
    const before = fs.readFileSync(authority)
    const code = `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      import { MemoryStore } from ${JSON.stringify(new URL('../host/store.js', import.meta.url).href)}
      const [root, file, project, first, second, phase] = process.argv.slice(1)
      if (phase === 'partial authority append') {
        const inode = fs.statSync(file).ino, write = fs.writeSync
        fs.writeSync = (fd, data, ...args) => {
          if (fs.fstatSync(fd).ino !== inode) return write(fd, data, ...args)
          const end = Buffer.from(data).indexOf(10, args[0] ?? 0)
          if (end < 0) throw new Error('expected authority revision')
          write(fd, data, args[0] ?? 0, end - (args[0] ?? 0) + 8)
          process.exit(73)
        }
      } else {
        const rename = fs.renameSync
        fs.renameSync = (from, to) => {
          if (to.endsWith('.recall-blocked')) process.exit(73)
          return rename(from, to)
        }
      }
      syncBuiltinESMExports()
      new MemoryStore({ root }).open().updateBatch([first, second], 'project', project, () => ({ status: 'deleted' }))
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, root, authority, PROJECT, a.id, b.id, phase],
      { encoding: 'utf8', timeout: 20_000 })
    assert.equal(child.status, 73, child.stderr)
    const committed = phase === 'before revocation'
    const reopened = openMemoryRuntime({ root })
    t.after(() => reopened.dispose())
    assert.equal(reopened.metrics.replayedRevisions, committed ? 2 : 0)
    const freshReports = createRecallReportStore(root, PROFILE)
    for (const entry of [a, b]) {
      assert.equal(reopened.store.find(entry.id, [target]).status, committed ? 'deleted' : 'active')
      assert.equal(reopened.index.search(entry.text, { projectKey: PROJECT, statuses: ['active'] })
        .some(hit => hit.record.id === entry.id), !committed)
      assert.equal(present(entry, new SourcePassageIndex(root)), !committed)
      assert.equal(freshReports.get(entry.name, PROJECT) !== null, !committed)
    }
    if (!committed) assert.deepEqual(fs.readFileSync(authority), before)
  })
}

test('forgetting an original with project and global derivatives rolls back both on an authority failure', t => {
  const { root, store, a, target, panel, present, passages, reports } = forgetFixture(t)
  const global = store.write({ kind: 'preference', scope: 'global', content: a.text,
    sourceRefs: [{ sourceId: a.sourceId }], confidence: .9 }).record
  const passage = passages.search(a.text, { projectKey: PROJECT }).find(hit => hit.record.sourceRefs[0].sourceId === a.sourceId)
  assert.ok(passage)
  const input = { ...target, id: passage.record.id }
  const projectFile = join(root, 'projects', PROJECT, 'memories.jsonl'), globalFile = join(root, 'global', 'memories.jsonl')
  const projectInode = fs.statSync(projectFile).ino, globalInode = fs.statSync(globalFile).ino
  const write = fs.writeSync
  let authorityWrites = 0
  fs.writeSync = (fd, data, ...args) => {
    if ([projectInode, globalInode].includes(fs.fstatSync(fd).ino) && ++authorityWrites === 2) {
      throw Object.assign(new Error('second authority write failed'), { code: 'EIO' })
    }
    return write(fd, data, ...args)
  }
  syncBuiltinESMExports()
  try { assert.throws(() => panel.removeMemory(input), /second authority write failed/u) }
  finally { fs.writeSync = write; syncBuiltinESMExports() }
  const reopened = new MemoryStore({ root }).open()
  assert.equal(reopened.find(global.id).status, 'active')
  assert.equal(reopened.find(a.id, [target]).status, 'active')
  assert.equal(present(a), true)
  assert.ok(reports.get(a.name, PROJECT))
  assert.equal(panel.removeMemory(input).status, 'deleted')
  const finished = new MemoryStore({ root }).open()
  assert.equal(finished.find(global.id).status, 'deleted')
  assert.equal(finished.find(a.id, [target]).status, 'deleted')
  assert.equal(present(a), false)
  assert.equal(reports.get(a.name, PROJECT), null)
})

test('a failed permanent removal preserves the revision and its evidence', t => {
  const { root, store, a, target, authority, present, reports } = forgetFixture(t)
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    if (to === authority) throw Object.assign(new Error('authority rename unavailable'), { code: 'EIO' })
    return rename(from, to)
  }
  syncBuiltinESMExports()
  try { assert.throws(() => store.purge(a.id, [target]), /authority rename unavailable/u) }
  finally { fs.renameSync = rename; syncBuiltinESMExports() }
  const reopened = new MemoryStore({ root }).open()
  assert.equal(reopened.find(a.id, [target]).status, 'active')
  assert.equal(reopened.purgedIds().has(a.id), false)
  assert.equal(present(a), true)
  assert.ok(reports.get(a.name, PROJECT))
})

test('forget retires all earlier reports of that record without touching the same id in another project', t => {
  const root = rootFor(t)
  const store = new MemoryStore({ root }).open()
  const reports = createRecallReportStore(root, PROFILE)
  const id = 'mem_shared_legacy_id', other = 'c'.repeat(64)
  const target = { scope: 'project', projectKey: PROJECT }
  for (const [projectKey, text] of [[PROJECT, '当前项目独立内容。'], [other, '另一项目独立内容。']]) {
    store.write({ id, kind: 'fact', scope: 'project', projectKey, content: text, confidence: .9 })
  }
  const first = report('old revision', id, null)
  reports.write('early', PROJECT, first)
  const unrelated = { ...report('same id elsewhere', id, null), projectKey: other }
  reports.write('other-project', other, unrelated)
  store.update(id, { tags: ['tag'] }, [target])
  store.remove(id, [target])
  assert.equal(reports.get('early', PROJECT), null)
  assert.equal(reports.write('late', PROJECT, first), false)
  assert.deepEqual(createRecallReportStore(root, PROFILE).get('other-project', other), unrelated)
})

test('forget retires a legacy cross-client report for a global memory even without a source', t => {
  const root = rootFor(t)
  const store = new MemoryStore({ root }).open()
  const reports = createRecallReportStore(root, PROFILE)
  const id = 'mem_global_legacy'
  store.write({ id, kind: 'preference', scope: 'global', content: '通用报告优先保留检查结果。', confidence: .9 })
  const legacy = report('ordinary preference', id, null)
  reports.write('legacy-hook', PROJECT, legacy)
  store.remove(id)
  assert.equal(createRecallReportStore(root, PROFILE).get('legacy-hook', PROJECT), null)
  assert.equal(reports.write('late-legacy-hook', PROJECT, legacy), false)
})

test('permanent deletion removes a stale same-source report file before cold reads', t => {
  const root = rootFor(t)
  const memories = new MemoryStore({ root }).open()
  const reports = createRecallReportStore(root, PROFILE)
  memories.write({ id: 'mem_purge', kind: 'fact', scope: 'project', projectKey: PROJECT,
    sourceRefs: [{ sourceId: SOURCE_A }], content: '待永久删除的派生证据。', confidence: .9 })
  const lastReport = report('purge source', 'mem_purge', SOURCE_A)
  reports.write('session-purge', PROJECT, lastReport)
  memories.setLifecycle({ onRecallRevoke: targets => reports.invalidateReferences(targets) })
  const backend = createPanelBackend({ root, store: memories, index: { upsert() {}, remove() {} }, config: {} })
  backend.removeMemory({ id: 'mem_purge', scope: 'project', projectKey: PROJECT })

  const key = createHash('sha256').update('session-purge').digest('hex')
  const file = join(root, 'recall-reports', `${key}.json`)
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessionKey: key, profileIdentity: PROFILE, projectKey: PROJECT, report: lastReport }), { mode: 0o600 })
  assert.equal(memories.find('mem_purge', [{ scope: 'project', projectKey: PROJECT }]).status, 'deleted')
  assert.equal(backend.purgeMemory({ id: 'mem_purge', scope: 'project', projectKey: PROJECT }).purged, true)
  assert.equal(fs.existsSync(file), false)
  assert.equal(createRecallReportStore(root, PROFILE).get('session-purge', PROJECT), null)
})

test('editing a recoverable record retires its old report revision but permits the new revision', t => {
  const root = rootFor(t)
  const memories = new MemoryStore({ root }).open()
  const reports = createRecallReportStore(root, PROFILE)
  const record = memories.write({ id: 'mem_editable', kind: 'fact', scope: 'project', projectKey: PROJECT,
    content: '第一版手写事实。', confidence: .9 }).record
  const makeReport = (revision, content) => ({ at: 10, projectKey: PROJECT, turnKey: `rev:${revision}`, outcome: 'completed', total: 1,
    questions: [{ query: `版本 ${revision}`, hits: [{ id: record.id, revision, sourceRefs: [] }],
      injected: [{ id: record.id, revision, sourceRefs: [], text: content }], notInjected: [],
      answerCoverage: 'covered', answerExcerpt: content }] })
  const oldReport = makeReport(record.revision, record.content)
  reports.write('session-editable', PROJECT, oldReport)
  const sessionKey = createHash('sha256').update('session-editable').digest('hex')
  const reportFile = join(root, 'recall-reports', `${sessionKey}.json`)
  const oldFile = fs.readFileSync(reportFile)
  memories.setLifecycle({ onRecallRevoke: targets => reports.invalidateReferences(targets) })

  const updated = memories.update(record.id, { content: '第二版手写事实。' }, [{ scope: 'project', projectKey: PROJECT }])
  assert.equal(updated.revision, 2)
  assert.equal(reports.get('session-editable', PROJECT), null)
  fs.writeFileSync(reportFile, oldFile, { mode: 0o600 })
  const cold = createRecallReportStore(root, PROFILE)
  assert.equal(cold.get('session-editable', PROJECT), null)
  assert.equal(cold.write('session-editable', PROJECT, oldReport), false)
  const currentReport = makeReport(updated.revision, updated.content)
  assert.equal(reports.write('session-editable', PROJECT, currentReport), true)
  assert.deepEqual(createRecallReportStore(root, PROFILE).get('session-editable', PROJECT), currentReport)
  const deleted = memories.remove(record.id, [{ scope: 'project', projectKey: PROJECT }])
  assert.equal(deleted.revision, 3)
  assert.equal(reports.get('session-editable', PROJECT), null)
  const restored = memories.update(record.id, { status: 'active' }, [{ scope: 'project', projectKey: PROJECT }], { restore: true })
  assert.equal(restored.revision, 4)
  assert.equal(reports.write('session-editable', PROJECT, makeReport(restored.revision, restored.content)), true)

  const sourced = memories.write({ id: 'mem_source_edit', kind: 'fact', scope: 'project', projectKey: PROJECT,
    sourceRefs: [{ sourceId: SOURCE_B }], content: '旧来源证据。', confidence: .9 }).record
  reports.write('session-source-edit', PROJECT, report('source edit', sourced.id, SOURCE_B))
  const sourcedUpdate = memories.update(sourced.id, { content: '新正文仍携带旧来源字段。' }, [{ scope: 'project', projectKey: PROJECT }])
  const staleSourceReport = report('stale source edit', sourced.id, SOURCE_B)
  const revise = question => ({ ...question,
    hits: question.hits.map(item => ({ ...item, revision: sourcedUpdate.revision })),
    injected: question.injected.map(item => ({ ...item, revision: sourcedUpdate.revision })),
    notInjected: question.notInjected.map(item => ({ ...item, revision: sourcedUpdate.revision })) })
  assert.equal(reports.get('session-source-edit', PROJECT), null)
  assert.equal(reports.write('session-source-edit', PROJECT, { ...staleSourceReport, questions: staleSourceReport.questions.map(revise) }), false)
})

test('injection totals count turns, not slots or repeated steps, across restart and revision',t=>{
  const root=rootFor(t), id='mem_turn_use', w=createRecallReportStore(root,PROFILE)
  const row={scope:'project',projectKey:PROJECT,id,revision:1}
  const read=(r=row)=>createRecallReportStore(root,PROFILE).usageFor([r])[0]
  for (const s of ['a','b']) for (let turn=1;turn<=3;turn++) {
    const r=report('turn'+turn,id,SOURCE_A)
    r.at=turn
    r.questions.push(...r.questions)
    for (let step=0;step<3;step++) w.write(s,PROJECT,r)
  }
  assert.deepEqual(read(),{recallCount:6,lastRecalledAt:3})
  assert.equal(read({...row,revision:2}),null)
  assert.equal(read({...row,projectKey:'d'.repeat(64)}),null)
  assert.equal(createRecallReportStore(root,'c'.repeat(64)).usageFor([row])[0],null)
  w.invalidateReferences({sourceIds:[SOURCE_A]})
  assert.equal(read(),null)
})
