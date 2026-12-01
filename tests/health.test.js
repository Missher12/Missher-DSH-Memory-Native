import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../index.js'
import { prepareStorage } from '../host/storage-boundary.js'
import { MemoryStore } from '../host/store.js'
import { memoryHealth, probeStorage } from '../host/health.js'

function harness(t, profile, config) {
  let route
  const handlers = {}, effects = []
  apply({ get: key => key === 'profileContext' ? profile : key === 'webServer' ? { register(value) { route = value; return () => {} } } : undefined,
    on: (key, fn) => { handlers[key] = fn; return () => {} }, effect: fn => { effects.push(fn); return () => {} }, logger: { warn() {}, info() {} } }, config)
  t.after(() => { for (const fn of effects) { try { fn()?.() } catch {} } })
  return { handlers, async call(method, input) {
    for (let i = 0; !route && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(route)
    const request = Readable.from([Buffer.from(JSON.stringify({ method, input }))]); request.method = 'POST'
    let result; await route.handler(request, { writeHead() {}, end(body) { result = JSON.parse(body) } })
    return result
  } }
}

test('diagnostic summary never serializes raw messages, paths, IDs or configuration', () => {
  const secret = 'private-api-key-and-memory-body'
  const report = memoryHealth({ isolation: 'profile', total: 5, deleted: 2,
    capture: { failed: 1, unknown: 1, tasks: [{ content: secret, id: secret }] },
    settingsIssue: { code: 'settings-invalid', message: secret }, maintenance: { backupError: { message: secret, path: secret } },
    store: { stats: () => [{ corrupt: 2, projectKey: secret, path: secret }] } })
  assert.equal(JSON.stringify(report).includes(secret), false)
  assert.deepEqual(report.issues, ['settings-invalid', 'backup-failed', 'corrupt-lines'])
  assert.equal(report.counts.failed, 1)
  assert.equal(report.counts.unknown, 1)
  assert.equal(report.status, 'attention')
})

test('waiting, disabled and pending health components do not report attention, and storage probe removes its temporary file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'memory-health-probe-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const probe = await probeStorage(root)
  assert.deepEqual(probe, { state: 'ready' })
  const report = memoryHealth({ isolation: 'profile', checks: {
    storage: { state: 'pending' }, panel: { transport: 'available', selfTest: 'pending' },
    hooks: { sessionEventRegistered: true, preStepRegistered: true, events: 0, preSteps: 0 },
    capture: { enabled: false }, extraction: { enabled: false }, semantic: { state: 'idle' },
    injection: { enabled: false }, obsidian: { enabled: false },
  } })
  assert.equal(report.status, 'ok')
  assert.equal(report.components.storage.state, 'running')
  assert.equal(report.components.panel.state, 'waiting')
  assert.equal(report.components.hooks.state, 'waiting')
  assert.equal(report.components.semantic.state, 'waiting')
  assert.equal(report.components.obsidian.state, 'disabled')
})

test('an active Obsidian reconfiguration reports running while watchers are being rebound', () => {
  const report = memoryHealth({ isolation: 'profile', checks: {
    obsidian: { enabled: true, running: true, lastAt: 123, errors: 0, watchersReady: false },
  } })
  assert.deepEqual(report.components.obsidian, { state: 'running', action: 'obsidian', issue: null })
  assert.equal(report.status, 'ok')
})

test('stopped completion history remains visible without requiring recovery', () => {
  const capture = { partial: 2, failed: 0, unknown: 0 }
  const checks = { capture: { enabled: true, ...capture, stoppedPartial: 2 },
    extraction: { enabled: true, lastStatus: 'partial' } }
  const stopped = memoryHealth({ isolation: 'profile', capture, checks })
  assert.equal(stopped.status, 'ok')
  assert.equal(stopped.counts.partial, 2)
  assert.equal(stopped.counts.stoppedPartial, 2)
  assert.equal(stopped.issues.includes('capture-incomplete'), false)
  assert.notEqual(stopped.components.extraction.state, 'attention')

  const unresolved = memoryHealth({ isolation: 'profile', capture: { ...capture, unknown: 1 }, checks })
  assert.equal(unresolved.status, 'ok')
  assert.equal(unresolved.counts.unknown, 1)
  assert.equal(unresolved.issues.includes('capture-unknown'), false)
})

test('capture readiness survives historical extraction errors but reports a live extraction failure', () => {
  const capture = { failed: 1, unknown: 3 }
  const checks = { hooks: { userMessages: 2 }, capture: { enabled: true } }
  for (const lastStatus of [null, 'done']) {
    const report = memoryHealth({ isolation: 'profile', capture,
      checks: { ...checks, extraction: { enabled: true, lastStatus } } })
    assert.equal(report.status, 'ok')
    assert.equal(report.components.capture.state, 'ready')
    assert.equal(report.counts.failed, 1)
    assert.equal(report.counts.unknown, 3)
  }

  for (const [lastStatus, issue] of [['failed', 'capture-incomplete'], ['unknown', 'capture-unknown']]) {
    const report = memoryHealth({ isolation: 'profile', capture,
      checks: { ...checks, extraction: { enabled: true, lastStatus } } })
    assert.equal(report.status, 'attention')
    assert.equal(report.components.capture.state, 'ready')
    assert.equal(report.components.extraction.issue, issue)
  }

  const missingRoute = memoryHealth({ isolation: 'profile', capture,
    checks: { ...checks, extraction: { enabled: true, routeUnavailable: 1 } } })
  assert.deepEqual(missingRoute.issues, ['extraction-route-unavailable'])
})

test('unavailable semantic search keeps keyword recall usable and reports the model issue separately', () => {
  const checks = { semantic: { state: 'failed' }, lexical: { runs: 1 } }
  const fallback = memoryHealth({ isolation: 'profile', checks })
  assert.equal(fallback.status, 'ok')
  assert.deepEqual(fallback.issues, ['semantic-failed'])
  assert.equal(fallback.components.semantic.state, 'attention')
  assert.equal(fallback.components.lexical.state, 'ready')
  assert.equal(memoryHealth({ isolation: 'profile',
    checks: { ...checks, lexical: { failures: 1 } } }).status, 'attention')
})

test('two native-profile compositions recall only their own global records and ownership failure leaves a usable read-only diagnostic panel', async t => {
  const home = mkdtempSync(join(tmpdir(), 'memory-native-profile-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profile = name => ({ name, home, dir: join(home, 'profiles', name) })
  const root = name => prepareStorage({ get: () => profile(name) }, {}).root
  new MemoryStore({ root: root('desktop') }).open().write({ kind: 'fact', scope: 'global', content: '北岚数据库版本是 MariaDB 11.4.7。', confidence: .95 })
  const a = harness(t, profile('desktop'), { capture: { enabled: false }, maintenance: { enabled: false } })
  const b = harness(t, profile('work'), { capture: { enabled: false }, maintenance: { enabled: false } })
  const ask = async session => {
    const messages = [{ role: 'user', content: '北岚数据库版本是什么？' }]
    return session.handlers['agent/pre-step']({ agent: { session: { id: 'fresh-chat', header: { cwd: home } } }, messages }, async () => ({ kind: 'enter', messages }))
  }
  assert.match(JSON.stringify(await ask(a)), /MariaDB 11\.4\.7/u)
  assert.doesNotMatch(JSON.stringify(await ask(b)), /MariaDB 11\.4\.7/u)
  assert.equal((await a.call('stats', {})).value.health.isolation, 'profile')
  const denied = harness(t, profile('work'), { dataDir: root('desktop') })
  assert.equal(denied.handlers['agent/pre-step'], undefined)
  const state = await denied.call('stats', {})
  assert.equal(state.ok, true); assert.equal(state.value.health.status, 'unavailable')
  assert.equal(state.value.health.issues[0], 'storage-owner-conflict')
  assert.equal(JSON.stringify(state).includes(home), false)
  assert.equal((await denied.call('list', { scope: 'global' })).ok, false)
})
