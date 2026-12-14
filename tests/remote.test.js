import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { appendUsage } from '../host/usage-log.js'
import { MemoryIndex } from '../host/search.js'
import { MemoryStore } from '../host/store.js'
import {
  PanelInputError,
  listMemories,
} from '../host/remote-contract.js'
import {
  bindWebServerPanel,
  createPanelBackend,
  dispatchPanel,
  handlePanelRequest,
  wirePanel,
} from '../host/remote.js'

const NOW = 1_700_000_000_000
const KEY = 'DSH-Memory-abc'
const OTHER_KEY = 'DSH-Other-def'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-'))
  if (t !== undefined && typeof t.after === 'function') {
    t.after(() => rmSync(root, { recursive: true, force: true }))
  }
  const store = new MemoryStore({ root, clock: () => NOW }).open()
  const index = new MemoryIndex()
  const config = { capture: { enabled: true }, inject: { enabled: true } }
  const backend = createPanelBackend({ store, index, config, root })
  return { root, store, index, config, backend }
}

function seed(store, index, overrides = {}) {
  const built = store.write({
    kind: 'fact',
    scope: 'project',
    projectKey: KEY,
    content: '该仓库使用 pnpm 并要求 Node 22 以上',
    tags: ['pnpm'],
    confidence: 0.9,
    importance: 0.7,
    ...overrides,
  })
  assert.equal(built.ok, true)
  index.upsert(built.record)
  return built.record
}

test('list projects only the requested scope and applies status/kind filters', (t) => {
  const { store, index, backend } = setup(t)
  seed(store, index, { content: '项目使用 pnpm 管理依赖' })
  seed(store, index, { kind: 'preference', content: '用户偏好中文回复', status: 'candidate' })
  seed(store, index, { scope: 'global', projectKey: null, content: '全局记忆使用本地 JSONL 存储' })

  const project = listMemories(backend, { scope: 'project', projectKey: KEY })
  assert.equal(project.items.length, 2)
  assert.equal(project.total, 2)

  const candidates = listMemories(backend, { scope: 'project', projectKey: KEY, status: 'candidate' })
  assert.equal(candidates.items.length, 1)
  assert.equal(candidates.items[0].kind, 'preference')

  const facts = listMemories(backend, { scope: 'project', projectKey: KEY, kind: 'fact' })
  assert.equal(facts.items.length, 1)
  assert.equal(facts.items[0].kind, 'fact')

  const global = listMemories(backend, { scope: 'global' })
  assert.equal(global.items.length, 1)
  assert.equal(global.items[0].scope, 'global')
})

test('list query is ranked by the shared index and matches CJK bigrams', (t) => {
  const { store, index, backend } = setup(t)
  seed(store, index, { content: '项目使用 pnpm 管理依赖', tags: ['pnpm'] })
  seed(store, index, { content: '用户偏好中文回复，代码注释用英文', tags: ['language'] })

  const hits = listMemories(backend, { scope: 'project', projectKey: KEY, query: '存储' })
  assert.equal(hits.items.length, 0)

  const dependency = listMemories(backend, { scope: 'project', projectKey: KEY, query: 'pnpm' })
  assert.equal(dependency.items.length, 1)
  assert.match(dependency.items[0].content, /pnpm/u)

  const chinese = listMemories(backend, { scope: 'project', projectKey: KEY, query: '中文' })
  assert.equal(chinese.items.length, 1)
  assert.match(chinese.items[0].content, /中文/u)

  const tagged = listMemories(backend, { scope: 'project', projectKey: KEY, query: 'pnpm' })
  assert.equal(tagged.shown, 1)
})

test('stats counts statuses, kinds, projects and capture flag', (t) => {
  const { store, index, backend } = setup(t)
  seed(store, index)
  const archived = seed(store, index, { kind: 'decision', content: '决定采用 JSONL 作为权威存储' })
  index.upsert(store.update(archived.id, { status: 'archived' }, [{ scope: 'project', projectKey: KEY }]))
  seed(store, index, { kind: 'preference', scope: 'global', projectKey: null, content: '全局偏好：简洁回答', status: 'candidate' })

  const stats = backend.stats({})
  assert.equal(stats.active, 1)
  assert.equal(stats.candidate, 1)
  assert.equal(stats.archived, 1)
  assert.equal(stats.superseded, 0)
  assert.equal(stats.total, 3)
  assert.equal(stats.projects, 1)
  assert.equal(stats.kinds.fact, 1)
  assert.equal(stats.kinds.decision, 0)
  assert.equal(stats.kinds.preference, 1)
  assert.equal(stats.captureEnabled, true)
  assert.equal(stats.injectEnabled, true)
  assert.equal(stats.currentProjectKey, KEY)
  assert.deepEqual(stats.projectKeys, [KEY])
  assert.equal(stats.avgConfidence, 0.9)
  assert.equal(typeof stats.lastCapturedAt, 'number')
})

test('session-only stats avoid the library scan and enforce the host project binding', async () => {
  const usage = { at: NOW, tokens: 35, items: 1, budget: 360 }
  const report = { projectKey: KEY }
  const backend = createPanelBackend({
    store: { aggregateStats: () => assert.fail('The chat meter must not read library totals') },
    config: { inject: { enabled: true } },
    synchronize: () => assert.fail('The chat meter must not synchronize the library'),
    getCaptureStatus: () => assert.fail('The chat meter must not read capture history'),
    getSessionProjectKey: async id => id === 'chat-a' ? KEY : null,
    getContextUsage: id => { assert.equal(id, 'chat-a'); return usage },
    getLastRecallAsync: (input, project) => input.sessionId === 'chat-a' &&
      project === KEY && (!input.projectKey || input.projectKey === KEY) ? report : null,
  })
  assert.deepEqual(await backend.stats({ sessionId: 'chat-a', sessionOnly: true }), {
    injectEnabled: true, contextUsage: usage, lastRecall: report,
  })
  for (const input of [{ sessionId: 'chat-b' }, { sessionId: 'chat-a', scope: 'project', projectKey: OTHER_KEY }, {}]) {
    assert.deepEqual(await backend.stats({ ...input, sessionOnly: true }), {
      injectEnabled: true, contextUsage: null, lastRecall: null,
    })
  }
})

test('list paginates and reports per-kind counts', (t) => {
  const { store, index, backend } = setup(t)
  for (let index2 = 0; index2 < 5; index2 += 1) seed(store, index, { kind: 'fact', content: `事实记录内容第 ${index2} 条，用于分页测试` })
  seed(store, index, { kind: 'decision', content: '决策记录用于分页测试' })
  seed(store, index, { kind: 'preference', content: '偏好记录用于分页测试' })

  const first = listMemories(backend, { scope: 'project', projectKey: KEY, limit: 2 })
  assert.equal(first.items.length, 2)
  assert.equal(first.total, 7)
  assert.equal(first.shown, 2)
  assert.equal(first.offset, 0)
  assert.deepEqual(first.kindCounts, { preference: 1, fact: 5, decision: 1, episode: 0 })

  const second = listMemories(backend, { scope: 'project', projectKey: KEY, limit: 2, offset: 2 })
  assert.equal(second.items.length, 2)
  assert.equal(second.offset, 2)
  assert.notEqual(first.items[0].id, second.items[0].id)

  const facts = listMemories(backend, { scope: 'project', projectKey: KEY, kind: 'fact', limit: 2, offset: 4 })
  assert.equal(facts.total, 5)
  assert.equal(facts.items.length, 1)
  assert.equal(facts.kindCounts.fact, 5)
  assert.equal(facts.kindCounts.decision, 1)
})

test('profile groups durable preferences into evidence-backed traits', (t) => {
  const { store, index, backend } = setup(t)
  const first = seed(store, index, { kind: 'preference', scope: 'global', projectKey: null, content: '用户偏好简洁直接的中文回答', confidence: 0.9, topic: '沟通' })
  seed(store, index, { kind: 'preference', scope: 'global', projectKey: null, content: '用户偏好简洁直接的回复', confidence: 0.8, topic: '沟通' })
  seed(store, index, { kind: 'fact', content: '该仓库使用 pnpm 管理依赖' })

  const profile = backend.profile({ limit: 5 })
  assert.equal(profile.total, 1)
  assert.equal(profile.traits[0].topic, '沟通')
  assert.equal(profile.traits[0].evidenceCount, 2)
  assert.ok(profile.traits[0].evidence.some((item) => item.id === first.id))
})

test('update appends a revision and keeps the index current', (t) => {
  const { store, index, backend } = setup(t)
  const record = seed(store, index, { status: 'candidate' })

  const approved = backend.update({ id: record.id, scope: 'project', projectKey: KEY, patch: { status: 'active' } })
  assert.equal(approved.record.status, 'active')
  assert.equal(approved.record.revision, 2)

  const edited = backend.update({
    id: record.id,
    scope: 'project',
    projectKey: KEY,
    patch: { content: '该仓库使用 pnpm 并要求 Node 24 以上', tags: ['pnpm', 'node'], pinned: true },
  })
  assert.equal(edited.record.revision, 3)
  assert.deepEqual(edited.record.tags, ['pnpm', 'node'])
  assert.equal(edited.record.pinned, true)

  assert.equal(listMemories(backend, { scope: 'project', projectKey: KEY, query: 'Node' }).items.length, 1)
  assert.equal(listMemories(backend, { scope: 'project', projectKey: KEY, query: '存储' }).items.length, 0)

  const reopened = new MemoryStore({ root: store.root, clock: () => NOW }).open()
  assert.equal(reopened.list('project', KEY)[0].revision, 3)
  assert.equal(reopened.list('project', KEY)[0].content, '该仓库使用 pnpm 并要求 Node 24 以上')
})

test('update rejects unknown fields, invalid status and missing records', (t) => {
  const { store, index, backend } = setup(t)
  const record = seed(store, index)

  assert.throws(
    () => backend.update({ id: record.id, scope: 'project', projectKey: KEY, patch: { scope: 'global' } }),
    (error) => error instanceof PanelInputError && /unsupported field/u.test(error.message),
  )
  assert.throws(
    () => backend.update({ id: record.id, scope: 'project', projectKey: KEY, patch: { status: 'deleted' } }),
    (error) => error instanceof PanelInputError && /status must be one of/u.test(error.message),
  )
  assert.throws(
    () => backend.update({ id: 'mem_missing', scope: 'project', projectKey: KEY, patch: { pinned: true } }),
    (error) => error instanceof PanelInputError && /not found/u.test(error.message),
  )
  assert.equal(index.size, 1)
  assert.equal(store.list('project', KEY)[0].revision, 1)
})

test('remove writes a tombstone and drops the index document', (t) => {
  const { store, index, backend } = setup(t)
  const record = seed(store, index)

  const removed = backend.removeMemory({ id: record.id, scope: 'project', projectKey: KEY })
  assert.equal(removed.status, 'deleted')
  assert.equal(removed.revision, 2)
  assert.equal(index.size, 0)
  assert.equal(listMemories(backend, { scope: 'project', projectKey: KEY }).items.length, 0)
  assert.equal(index.search('pnpm', { projectKey: KEY }).length, 0)

  const tombstone = store.find(record.id, [{ scope: 'project', projectKey: KEY }])
  assert.equal(tombstone.status, 'deleted')
  assert.throws(
    () => backend.removeMemory({ id: record.id, scope: 'global' }),
    (error) => error instanceof PanelInputError,
  )
})

test('rebuildIndex restores a stale index from the JSONL authority', (t) => {
  const { store, index, backend } = setup(t)
  const record = seed(store, index)
  index.remove(record.id)
  assert.equal(index.size, 0)

  const rebuilt = backend.rebuildIndex({})
  assert.equal(rebuilt.indexed, 1)
  assert.equal(listMemories(backend, { scope: 'project', projectKey: KEY, query: 'pnpm' }).items.length, 1)
})

test('the latest-touched project becomes the implicit current project', (t) => {
  const { root, store, index, backend } = setup(t)
  seed(store, index, { projectKey: KEY, content: '第一个项目的记忆内容' })
  seed(store, index, { projectKey: OTHER_KEY, content: '第二个项目的记忆内容' })

  const first = join(root, 'projects', KEY, 'memories.jsonl')
  const second = join(root, 'projects', OTHER_KEY, 'memories.jsonl')
  utimesSync(first, new Date(NOW - 60_000), new Date(NOW - 60_000))
  utimesSync(second, new Date(NOW), new Date(NOW))

  const listed = listMemories(backend, { scope: 'project' })
  assert.equal(listed.currentProjectKey, OTHER_KEY)
  assert.equal(listed.projectKey, OTHER_KEY)
  assert.equal(listed.items.length, 1)
  assert.match(listed.items[0].content, /第二个项目/u)
})

test('projectBrief is project-scoped, sectioned and paginates the global item order', (t) => {
  const { store, backend } = setup(t)
  store.write({ id: 'brief-current', kind: 'fact', scope: 'project', projectKey: KEY,
    content: '当前约束：Node 22', status: 'active', confidence: 0.9,
    sourceRefs: [{ sourceId: 'src_012345678901234567890123', from: 0, to: 11, excerpt: 'Node 22 is set' }] }, { now: NOW })
  store.write({ id: 'brief-decision', kind: 'decision', scope: 'project', projectKey: KEY,
    content: '决定保留 JSONL，因为可以重建索引。', status: 'active', confidence: 0.9 }, { now: NOW })
  store.write({ id: 'brief-history', kind: 'fact', scope: 'project', projectKey: KEY,
    content: '旧期限为 17 天。', status: 'superseded', validFrom: NOW - 10_000, validTo: NOW - 1,
    confidence: 0.9 }, { now: NOW })
  store.write({ id: 'brief-candidate', kind: 'fact', scope: 'project', projectKey: KEY,
    content: '待确认的端口是 7319。', status: 'candidate', confidence: 0.4 }, { now: NOW })
  store.write({ id: 'brief-other-project', kind: 'fact', scope: 'project', projectKey: OTHER_KEY,
    content: '另一个项目的秘密值', status: 'active', confidence: 0.9 }, { now: NOW })
  store.write({ id: 'brief-global', kind: 'fact', scope: 'global', projectKey: null,
    content: '全局偏好', status: 'active', confidence: 0.9 }, { now: NOW })

  const first = backend.projectBrief({ projectKey: KEY, limit: 2 })
  assert.equal(first.total, 4)
  assert.equal(first.nextOffset, 2)
  assert.deepEqual(first.sections.map(section => section.id), ['current', 'decisions'])
  assert.equal(first.sections[0].items[0].content, '当前约束：Node 22')
  assert.deepEqual(first.sections[0].items[0].sourceRefs, [], 'a stored source ID without an authorized original is not a quote')
  const second = backend.projectBrief({ projectKey: KEY, limit: 2, offset: 2 })
  assert.deepEqual(second.sections.map(section => section.id), ['history', 'unresolved'])
  const items = second.sections.flatMap(section => section.items)
  assert.deepEqual(items.map(item => item.id), ['brief-history', 'brief-candidate'])
  assert.ok(items.every(item => item.scope === 'project' && item.projectKey === KEY))
  assert.ok(items.every(item => !item.content.includes('另一个项目') && !item.content.includes('全局')))
  assert.equal(second.nextOffset, null)
  assert.throws(() => backend.projectBrief({}), /projectKey/u)
})

test('dispatchPanel refuses unknown methods', async () => {
  const { backend } = setup()
  await assert.rejects(
    () => dispatchPanel(backend, 'dropEverything', {}),
    (error) => error instanceof PanelInputError && /unknown panel method/u.test(error.message),
  )
  const stats = await dispatchPanel(backend, 'stats', {})
  assert.equal(stats.total, 0)
})

class MockRequest extends EventEmitter {
  constructor(method, body) {
    super()
    this.method = method
    this.body = body
  }
}

function mockResponse() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(statusCode, headers) {
      this.statusCode = statusCode
      this.headers = headers
    },
    end(chunk) {
      if (chunk !== undefined) this.body += chunk
    },
  }
}

async function exchange(backend, method, payload) {
  const request = new MockRequest(method, payload === undefined ? '' : JSON.stringify(payload))
  const response = mockResponse()
  const pending = handlePanelRequest(backend, request, response)
  request.emit('data', Buffer.from(request.body))
  request.emit('end')
  await pending
  return { response, payload: response.body === '' ? null : JSON.parse(response.body) }
}

test('the web-server fallback answers with one JSON envelope', async (t) => {
  const { store, index, backend } = setup(t)
  seed(store, index)

  const ok = await exchange(backend, 'POST', { method: 'stats', input: { scope: 'project' } })
  assert.equal(ok.response.statusCode, 200)
  assert.equal(ok.response.headers['cache-control'], 'no-store')
  assert.equal(ok.payload.ok, true)
  assert.equal(ok.payload.value.total, 1)

  const listed = await exchange(backend, 'POST', { method: 'list', input: { scope: 'project', projectKey: KEY } })
  assert.equal(listed.payload.value.items.length, 1)

  const denied = await exchange(backend, 'POST', { method: 'dropEverything', input: {} })
  assert.equal(denied.payload.ok, false)
  assert.equal(denied.payload.error.code, 'invalid-input')

  const get = await exchange(backend, 'GET')
  assert.equal(get.response.statusCode, 405)
  assert.equal(get.response.headers.allow, 'POST')
})


test('the web-server fallback registers a token route and a boot global', (t) => {
  const { backend } = setup(t)
  const routes = []
  const listeners = []
  const effects = []
  const ctx = {
    get(name) {
      if (name !== 'webServer') return undefined
      return {
        register(route) {
          routes.push(route)
          return () => {
            routes.splice(routes.indexOf(route), 1)
          }
        },
      }
    },
    on(name, listener) {
      listeners.push({ name, listener })
      return () => listeners.splice(listeners.indexOf(listeners[listeners.length - 1]), 1)
    },
    effect(fn) {
      effects.push(fn())
      return () => {}
    },
    logger: { warn() {} },
  }

  const bound = bindWebServerPanel(ctx, backend)
  assert.equal(bound.transport, 'web-server')
  assert.match(bound.path, /^\/dsh-memory\/[0-9a-f]{32}$/u)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'exact')
  assert.equal(routes[0].path, bound.path)

  const table = []
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].name, 'webserver/index-inject')
  listeners[0].listener(table)
  assert.deepEqual(table, [{ kind: 'global', name: '__DSH_MEMORY__', value: { transport: 'web-server', path: bound.path } }])

  assert.equal(effects.length, 1)
  effects[0]()
  assert.equal(routes.length, 0)
})

test('wirePanel falls back to the web server when the protocol import fails', async (t) => {
  const { backend } = setup(t)
  const routes = []
  const warnings = []
  const ctx = {
    get(name) {
      if (name !== 'webServer') return undefined
      return {
        register(route) {
          routes.push(route)
          return () => routes.splice(routes.indexOf(route), 1)
        },
      }
    },
    on() {
      return () => {}
    },
    effect(fn) {
      fn()
      return () => {}
    },
    logger: { warn(message) { warnings.push(message) } },
  }
  const result = await wirePanel(ctx, { store: backend.store, index: backend.index, config: backend.config })
  assert.equal(result.transport, 'web-server')
  assert.equal(routes.length, 1)
  assert.match(routes[0].path, /^\/dsh-memory\//u)
  assert.match(warnings.join('\n'), /webServer fallback/u)
})

test('wirePanel reports unavailable when neither carrier can bind', async (t) => {
  const { backend } = setup(t)
  const warnings = []
  const ctx = {
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    effect(fn) {
      fn()
      return () => {}
    },
    logger: { warn(message) { warnings.push(message) } },
  }
  const result = await wirePanel(ctx, { store: backend.store, index: backend.index, config: backend.config })
  assert.equal(result.transport, 'unavailable')
  assert.match(result.reason, /webServer fallback/u)
  assert.equal(warnings.length, 1)
})

test('panel actions feed back into confidence and importance', (t) => {
  const { store, index, backend } = setup(t)
  const record = seed(store, index, { status: 'candidate', confidence: 0.5, importance: 0.5 })
  const approved = backend.update({ id: record.id, scope: 'project', projectKey: KEY, patch: { status: 'active' } })
  assert.equal(approved.record.status, 'active')
  assert.ok(Math.abs(approved.record.confidence - 0.6) < 1e-9)
  assert.ok(Math.abs(approved.record.importance - 0.55) < 1e-9)

  const edited = backend.update({
    id: record.id,
    scope: 'project',
    projectKey: KEY,
    patch: { content: '该仓库使用 pnpm 并要求 Node 24 以上' },
  })
  assert.ok(Math.abs(edited.record.importance - 0.6) < 1e-9)

  const pinned = backend.update({ id: record.id, scope: 'project', projectKey: KEY, patch: { pinned: true } })
  assert.ok(pinned.record.importance >= 0.9)
})


test('updateSettings validates fields and calls the activation callback', (t) => {
  const { backend } = setup(t)
  const patches = []
  backend.applySettings = (patch) => {
    patches.push(patch)
    return { ...patch }
  }
  const result = backend.updateSettings({ injectMaxTokens: 800, captureEnabled: false })
  assert.equal(patches.length, 1)
  assert.deepEqual(patches[0], { injectMaxTokens: 800, captureEnabled: false })
  assert.equal(result.settings.captureEnabled, false)
  assert.throws(() => backend.updateSettings({ unknown: 1 }), /unsupported field/u)
  assert.throws(() => backend.updateSettings({ captureEnabled: 'yes' }), /must be a boolean/u)
  assert.throws(() => backend.updateSettings({}), /at least one field/u)
})

test('structured settings updates send only the requested fields with a compare baseline', async t => {
  const { backend } = setup(t)
  let received
  backend.applySettings = (patch, expected) => {
    received = { patch, expected }
    return { captureEnabled: false, retentionEpisodeDays: 0 }
  }
  const result = await dispatchPanel(backend, 'updateSettings', {
    changes: { captureEnabled: false, retentionEpisodeDays: 0 },
    expected: { captureEnabled: true, retentionEpisodeDays: 90 },
  })
  assert.deepEqual(received, {
    patch: { captureEnabled: false, retentionEpisodeDays: 0 },
    expected: { captureEnabled: true, retentionEpisodeDays: 90 },
  })
  assert.equal(result.settings.retentionEpisodeDays, 0)
  for (const value of ['', 25.5, -1, 36501]) {
    assert.throws(() => backend.updateSettings({ changes: { retentionEpisodeDays: value }, expected: { retentionEpisodeDays: 90 } }), /retentionEpisodeDays/u)
  }
  assert.throws(() => backend.updateSettings({ changes: { injectMaxTokens: 99 }, expected: { injectMaxTokens: 600 } }), /injectMaxTokens/u)
})

test('settings conflicts return the value read from the locked settings file', async t => {
  const { backend } = setup(t)
  backend.config.inject.maxTokens = 600
  backend.applySettings = () => ({ settingsConflict: true, conflicts: [{ field: 'injectMaxTokens', current: 650 }], current: { injectMaxTokens: 650 } })
  const result = await dispatchPanel(backend, 'updateSettings', {
    changes: { injectMaxTokens: 700 }, expected: { injectMaxTokens: 600 },
  })
  assert.deepEqual(result.currentValues, { injectMaxTokens: 650 })
})

test('export, import and backup round-trip through the panel operations', async (t) => {
  const source = setup(t)
  const target = setup(t)
  seed(source.store, source.index, { content: '导出用的项目记忆内容' })
  seed(source.store, source.index, { kind: 'preference', scope: 'global', projectKey: null, content: '导出用的全局偏好内容' })

  const payload = source.backend.exportData()
  assert.equal(payload.global.length, 1)
  assert.equal(payload.projects[KEY].length, 1)

  const dry = target.backend.importData({ payload, dryRun: true })
  assert.equal(dry.imported, 2)
  assert.equal(target.store.listAll().length, 0)

  const applied = target.backend.importData({ payload })
  assert.equal(applied.imported, 2)
  assert.equal(target.store.listAll().length, 2)
  assert.equal(listMemories(target.backend, { scope: 'project', projectKey: KEY, query: '导出' }).items.length, 1)

  const backup = await source.backend.backup()
  assert.ok(typeof backup.path === 'string')
  assert.ok(existsSync(backup.path))
})

test('stats exposes the last injection estimate', (t) => {
  const { backend } = setup(t)
  backend.getLastInjection = () => ({ at: NOW, tokens: 280, items: 4, budget: 360, followUp: false })
  const stats = backend.stats({ scope: 'project', projectKey: KEY })
  assert.equal(stats.lastInjection.tokens, 280)
  assert.equal(stats.lastInjection.budget, 360)
})

test('stats exposes the latest evidence recall report', (t) => {
  const { backend } = setup(t)
  const report = {
    at: NOW, covered: [], missing: ['部署时间'], providerState: 'completed', completionState: 'completed',
    provider: null, usage: { totalTokens: 19 }, estimatedPromptTokens: 122,
  }
  backend.getLastRecall = () => report
  assert.deepEqual(backend.stats({}).lastRecall, report)
})

test('recycle bin lists tombstones, restores and purges them', (t) => {
  const { backend } = setup(t)
  const record = seed(backend.store, backend.index)
  backend.removeMemory({ id: record.id, scope: 'project', projectKey: KEY })
  const deleted = listMemories(backend, { scope: 'project', projectKey: KEY, status: 'deleted' })
  assert.equal(deleted.total, 1)
  assert.equal(deleted.items[0].id, record.id)

  const restored = backend.restoreMemory({ id: record.id, scope: 'project', projectKey: KEY })
  assert.equal(restored.record.status, 'active')
  assert.equal(listMemories(backend, { scope: 'project', projectKey: KEY }).total, 1)
  assert.throws(() => backend.restoreMemory({ id: record.id, scope: 'project', projectKey: KEY }), /only deleted/u)

  backend.removeMemory({ id: record.id, scope: 'project', projectKey: KEY })
  const purged = backend.purgeMemory({ id: record.id, scope: 'project', projectKey: KEY })
  assert.equal(purged.purged, true)
  assert.equal(listMemories(backend, { scope: 'project', projectKey: KEY, status: 'deleted' }).total, 0)
  assert.equal(listMemories(backend, { scope: 'project', projectKey: KEY }).total, 0)
  assert.throws(() => backend.purgeMemory({ id: record.id, scope: 'project', projectKey: KEY }), /not found/u)
})

test('history exposes every revision of a record', (t) => {
  const { backend } = setup(t)
  const record = seed(backend.store, backend.index)
  backend.update({ id: record.id, scope: 'project', projectKey: KEY, patch: { content: '该仓库使用 pnpm 并要求 Node 24 以上' } })
  const history = backend.history({ id: record.id, scope: 'project', projectKey: KEY })
  assert.deepEqual(history.revisions.map((revision) => revision.revision), [2, 1])
  assert.match(history.revisions[0].content, /Node 24/u)
})

test('bulk actions update many records and report failures', (t) => {
  const { backend } = setup(t)
  const first = seed(backend.store, backend.index, { content: '第一条批量记忆内容' })
  const second = seed(backend.store, backend.index, { content: '第二条批量记忆内容' })
  const archived = backend.bulkAction({ action: 'archive', scope: 'project', projectKey: KEY, ids: [first.id, second.id, 'mem_missing'], atomic: false })
  assert.deepEqual([...archived.updated].sort(), [first.id, second.id].sort())
  assert.equal(archived.failedCount, 1)
  assert.equal(archived.failed[0].id, 'mem_missing')

  const deleted = backend.bulkAction({ action: 'delete', scope: 'project', projectKey: KEY, ids: [first.id] })
  assert.equal(deleted.updatedCount, 1)
  assert.equal(listMemories(backend, { scope: 'project', projectKey: KEY, status: 'deleted' }).total, 1)

  const restored = backend.bulkAction({ action: 'restore', scope: 'project', projectKey: KEY, ids: [first.id, second.id], atomic: false })
  assert.equal(restored.updatedCount, 1)
  assert.equal(restored.failedCount, 1)
})

test('restoreRevision writes an old version as a new active revision', (t) => {
  const { backend } = setup(t)
  const record = seed(backend.store, backend.index)
  backend.update({ id: record.id, scope: 'project', projectKey: KEY, patch: { content: '第二版内容，要求 Node 24' } })
  const restored = backend.restoreRevision({ id: record.id, scope: 'project', projectKey: KEY, revision: 1 })
  assert.equal(restored.record.revision, 3)
  assert.equal(restored.record.status, 'active')
  assert.match(restored.record.content, /Node 22/u)
  assert.throws(() => backend.restoreRevision({ id: record.id, scope: 'project', projectKey: KEY, revision: 99 }), /revision not found/u)
})

test('list filters by topic and reports topic counts', (t) => {
  const { backend } = setup(t)
  seed(backend.store, backend.index, { content: '记忆采用 JSONL 存储', topic: '存储' })
  seed(backend.store, backend.index, { content: '面板采用分组设置', topic: '面板' })
  seed(backend.store, backend.index, { content: '没有主题的一条记忆' })
  const all = listMemories(backend, { scope: 'project', projectKey: KEY })
  assert.equal(all.total, 3)
  assert.equal(all.topicCounts['存储'], 1)
  assert.equal(all.topicCounts['面板'], 1)
  assert.equal(all.topicCounts['__none__'], 1)

  const stored = listMemories(backend, { scope: 'project', projectKey: KEY, topic: '存储' })
  assert.equal(stored.total, 1)
  assert.match(stored.items[0].content, /JSONL/u)

  const none = listMemories(backend, { scope: 'project', projectKey: KEY, topic: '__none__' })
  assert.equal(none.total, 1)
  assert.equal(none.items[0].topic, null)
})

test('bulk actions roll back atomically when one id fails', (t) => {
  const { backend } = setup(t)
  const first = seed(backend.store, backend.index, { content: '原子批量一' })
  const second = seed(backend.store, backend.index, { content: '原子批量二' })
  const result = backend.bulkAction({ action: 'archive', scope: 'project', projectKey: KEY, ids: [first.id, second.id, 'mem_missing'] })
  assert.equal(result.failedCount, 1)
  assert.equal(result.rolledBack, true)
  assert.equal(result.updatedCount, 0)
  assert.equal(backend.store.find(first.id, [{ scope: 'project', projectKey: KEY }]).status, 'active')
  assert.equal(backend.store.find(second.id, [{ scope: 'project', projectKey: KEY }]).status, 'active')
})

test('bulk tag merges tags without duplicating them', (t) => {
  const { backend } = setup(t)
  const record = seed(backend.store, backend.index, { tags: ['pnpm'] })
  const result = backend.bulkAction({ action: 'tag', scope: 'project', projectKey: KEY, ids: [record.id], tags: ['pnpm', 'node'] })
  assert.equal(result.updatedCount, 1)
  const updated = backend.store.find(record.id, [{ scope: 'project', projectKey: KEY }])
  assert.deepEqual([...updated.tags].sort(), ['node', 'pnpm'])
})

test('topic suggestions find near-duplicates and merge them', (t) => {
  const { backend } = setup(t)
  seed(backend.store, backend.index, { content: '项目部署流程与回滚步骤说明', topic: '部署' })
  seed(backend.store, backend.index, { content: '项目部署回滚与验证步骤说明', topic: '部署流程' })
  seed(backend.store, backend.index, { content: '项目存储方案与迁移步骤说明', topic: '存储' })
  const suggestions = backend.topicSuggestions({ scope: 'project', projectKey: KEY })
  assert.ok(suggestions.suggestions.some((item) => item.from === '部署' && item.to === '部署流程'))
  const merged = backend.mergeTopics({ scope: 'project', projectKey: KEY, from: '部署', to: '部署流程' })
  assert.equal(merged.merged, 1)
  const topics = backend.store.list('project', KEY).map((record) => record.topic).sort()
  assert.deepEqual(topics, ['存储', '部署流程', '部署流程'])
})

test('Obsidian RPC exports and imports through the panel backend', (t) => {
  const { backend, root } = setup(t)
  const vault = join(root, 'obsidian-vault')
  mkdirSync(vault, { recursive: true })
  backend.config.obsidian = { vaultPath: vault, folder: 'DSH Memory' }
  seed(backend.store, backend.index, { content: '导出到 Obsidian 的 RPC 测试记忆' })
  const exported = backend.obsidianExport({})
  assert.equal(exported.written, 1)
  const imported = backend.obsidianImport({ dryRun: true })
  assert.equal(imported.preview.length, 0)
  assert.equal(imported.skipped, 1)
  const status = backend.obsidianStatus({})
  assert.equal(status.folder, 'DSH Memory')
  assert.ok(status.lastSync !== null)
})

test('updateSettings accepts Obsidian path and folder', (t) => {
  const { backend } = setup(t)
  const patches = []
  backend.applySettings = (patch) => { patches.push(patch); return { ...patch } }
  const result = backend.updateSettings({ obsidianVaultPath: '/Users/me/Vault', obsidianFolder: 'DSH Notes' })
  assert.deepEqual(patches[0], { obsidianVaultPath: '/Users/me/Vault', obsidianFolder: 'DSH Notes' })
  assert.equal(result.settings.obsidianFolder, 'DSH Notes')
  assert.throws(() => backend.updateSettings({ obsidianFolder: 42 }), /must be a string/u)
})

test('knowledgeGraph returns topics and nodes for the panel', (t) => {
  const { backend } = setup(t)
  seed(backend.store, backend.index, { content: '知识图谱节点一', topic: '存储', tags: ['jsonl'] })
  seed(backend.store, backend.index, { content: '知识图谱节点二', topic: '面板', tags: ['jsonl'] })
  const graph = backend.knowledgeGraph({ scope: 'project', projectKey: KEY })
  assert.equal(graph.memoryCount, 2)
  assert.ok(graph.hubs.some((hub) => hub.label === '存储'))
  assert.ok(graph.edges.some((edge) => edge.type === 'tag' && edge.label === 'jsonl'))
})

test('knowledgePromote writes a long-term note and graph exposes it', (t) => {
  const { backend } = setup(t)
  const record = seed(backend.store, backend.index, { content: '可提升为知识的长期记忆', topic: '存储' })
  const promoted = backend.knowledgePromote({ id: record.id, scope: 'project', projectKey: KEY })
  assert.equal(promoted.ok, true)
  const graph = backend.knowledgeGraph({ scope: 'project', projectKey: KEY })
  assert.ok(graph.nodes.some((node) => node.type === 'note'))
  assert.ok(graph.edges.some((edge) => edge.type === 'knowledge'))
})


test('stats exposes extraction telemetry', (t) => {
  const { backend } = setup(t)
  backend.getLastExtraction = () => ({ at: 1, promptTokens: 812, transcriptChars: 4200, items: 2, applied: 2 })
  const stats = backend.stats({})
  assert.equal(stats.lastExtraction.promptTokens, 812)
  assert.equal(stats.lastExtraction.applied, 2)
})

test('stats exposes a seven-day token usage series', (t) => {
  const { backend, root } = setup(t)
  appendUsage(root, { at: Date.now(), kind: 'inject', tokens: 320, items: 3, budget: 352 })
  appendUsage(root, { at: Date.now(), kind: 'extract', tokens: 700, items: 1, applied: 1, calls: 1 })
  const stats = backend.stats({})
  assert.equal(stats.usage.windowDays, 7)
  assert.equal(stats.usage.days.length, 7)
  assert.equal(stats.usage.totals.injectTokens, 320)
  assert.equal(stats.usage.totals.extractTokens, 700)
  assert.equal(stats.usage.days[6].inject.calls, 1)
})

test('knowledgeNote reads and knowledgeSave writes a promoted note', (t) => {
  const { backend } = setup(t)
  const record = seed(backend.store, backend.index, { content: '知识笔记编辑测试', topic: '存储' })
  const promoted = backend.knowledgePromote({ id: record.id, scope: 'project', projectKey: KEY })
  const file = promoted.path.split('/').pop()
  const note = backend.knowledgeNote({ file })
  assert.equal(note.title, '知识笔记编辑测试')
  assert.equal(note.topic, '存储')
  assert.equal(note.scope, 'project')
  assert.equal(note.projectKey, KEY)
  assert.deepEqual(backend.knowledgeList().notes[0] && [backend.knowledgeList().notes[0].scope, backend.knowledgeList().notes[0].projectKey], ['project', KEY])
  assert.throws(() => backend.knowledgeSave({
    file, title: note.title, body: note.body, topic: note.topic, tags: note.tags,
    scope: 'global', projectKey: null, expectedMtimeMs: note.mtimeMs,
  }), PanelInputError)
  const saved = backend.knowledgeSave({
    file,
    title: '编辑后的标题',
    body: note.body,
    topic: '持久化',
    tags: ['jsonl'],
    expectedMtimeMs: note.mtimeMs,
  })
  assert.equal(saved.saved, true)
  assert.equal(backend.knowledgeNote({ file }).title, '编辑后的标题')
  assert.equal(backend.knowledgeList().notes[0].title, '编辑后的标题')
})

test('knowledgeSync exports notes to the vault and imports them back', (t) => {
  const { backend } = setup(t)
  const vault = mkdtempSync(join(tmpdir(), 'dsh-memory-vault-'))
  t.after(() => rmSync(vault, { recursive: true, force: true }))
  backend.config.obsidian = { vaultPath: vault, folder: 'KB' }
  const record = seed(backend.store, backend.index, { content: '知识同步测试', topic: '存储' })
  backend.knowledgePromote({ id: record.id, scope: 'project', projectKey: KEY })
  const exported = backend.knowledgeSync({ direction: 'export' })
  assert.equal(exported.written, 1)
  const target = join(vault, 'KB', 'knowledge', `${record.id}.md`)
  assert.ok(existsSync(target))
  const imported = backend.knowledgeSync({ direction: 'import' })
  assert.equal(imported.skipped, 1)
  assert.equal(imported.conflicts, 0)
  assert.throws(() => backend.knowledgeSync({ direction: 'sideways' }), PanelInputError)
})

test('forgotten knowledge is withheld from the editor and manual sync across writers', t => {
  const { backend, root, store, index } = setup(t)
  const vault = join(root, 'vault')
  mkdirSync(vault)
  backend.config.obsidian = { vaultPath: vault, folder: 'KB' }
  const scope = { scope: 'project', projectKey: KEY }
  const other = { scope: 'project', projectKey: OTHER_KEY }
  const record = seed(store, index, { ...scope, content: '后来撤销的项目编号 RIVER-324。' })
  const unrelated = seed(store, index, { ...other, content: '另一项目的知识仍然可读。' })
  const promoted = backend.knowledgePromote({ ...scope, id: record.id })
  const file = record.id + '.md'
  backend.knowledgePromote({ ...other, id: unrelated.id })
  const original = readFileSync(promoted.path, 'utf8')
  const edited = original + '\n## 手写补充\n独立的审批备忘。\n'
  writeFileSync(promoted.path, edited)
  const stand = '---\ndsh_knowledge: true\nscope: global\n---\n# 独立手记\n\n这份笔记由作者自己记录。\n'
  writeFileSync(join(root, 'knowledge', 'standalone.md'), stand)
  const source = join(vault, 'KB', 'knowledge')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'renamed-old.md'), original)
  const otherFile = unrelated.id + '.md'
  const liveOtherText = readFileSync(join(root, 'knowledge', otherFile), 'utf8')
  writeFileSync(join(source, 'widened.md'), liveOtherText.replace(/^scope: .+$/mu, 'scope: global')
    .replace(/^projectKey: .+$/mu, 'projectKey: null'))
  const stale = backend.knowledgeNote({ file })
  const writer = new MemoryStore({ root }).open()
  assert.equal(writer.remove(record.id, [scope]).status, 'deleted')

  assert.throws(() => backend.knowledgeNote({ file }), PanelInputError)
  assert.throws(() => backend.knowledgeSave({ ...stale, title: '过期编辑' }), PanelInputError)
  assert.deepEqual(backend.knowledgeList().notes.map(note => note.file).sort(), [unrelated.id + '.md', 'standalone.md'].sort())
  assert.doesNotMatch(JSON.stringify(backend.knowledgeGraph({ scope: 'all' })), /RIVER-324|renamed-old/u)
  assert.equal(backend.knowledgeSync({ direction: 'export' }).written, 2)
  assert.equal(existsSync(join(source, file)), false)
  assert.equal(backend.knowledgeSync({ direction: 'import' }).imported, 0)
  assert.equal(existsSync(join(root, 'knowledge', 'renamed-old.md')), false)
  assert.equal(existsSync(join(root, 'knowledge', 'widened.md')), false)
  assert.equal(readFileSync(promoted.path, 'utf8'), edited, 'retain the hand-edited original in place')
  assert.equal(readFileSync(join(source, 'standalone.md'), 'utf8'), stand)
})

test('stats exposes capture queue counts and retry reports the original reason', (t) => {
  const { backend } = setup(t)
  const counts = { total: 3, pending: 1, running: 0, done: 1, partial: 0, failed: 0, unknown: 1, skipped: 0 }
  backend.getCaptureStatus = () => ({ counts, tasks: [] })
  backend.retryCapture = (id, options) => ({ ok: true, id, confirmUnknown: options.confirmUnknown })
  assert.deepEqual(backend.stats({}).capture, counts)
  assert.deepEqual(backend.captureStatus().counts, counts)
  const id = 'cap_' + 'a'.repeat(24)
  assert.equal(backend.captureRetry({ taskId: id, confirmUnknown: true }).ok, true)
  assert.throws(() => backend.captureRetry({ taskId: '' }), PanelInputError)
})

test('query pagination counts and returns matches beyond the 200-row page limit', (t) => {
  const { store, index, backend } = setup(t)
  for (let indexNumber = 0; indexNumber < 250; indexNumber += 1) {
    const built = store.write({
      scope: 'global', kind: 'fact', content: `批量分页验收事实编号 ${indexNumber}`,
      confidence: 0.9, importance: 0.6,
    })
    assert.equal(built.ok, true)
  }
  backend.index = new MemoryIndex().rebuild(store.listAll())
  const first = listMemories(backend, { scope: 'global', query: '批量分页验收', limit: 200, offset: 0 })
  const second = listMemories(backend, { scope: 'global', query: '批量分页验收', limit: 200, offset: 200 })
  assert.equal(first.total, 250)
  assert.equal(first.items.length, 200)
  assert.equal(second.items.length, 50)
  assert.equal(new Set([...first.items, ...second.items].map((record) => record.id)).size, 250)
})

test('graph query bypasses the startup preview cap and pages the full store',t=>{
 const {backend}=setup(t)
 const rows=Array.from({length:1250},(_,i)=>({id:'mem_full'+i,kind:'fact',status:'active',scope:'global',projectKey:null,topic:'小主题'+i,content:'完整图谱 '+i,tags:[],updatedAt:i}))
 backend.store={listAll:()=>rows}
 backend.getGraphRecords=()=>({total:1250,records:rows.slice(0,1000)})
 const page=backend.knowledgeGraph({scope:'all',query:'完整图谱 1249',limit:10})
 assert.ok(page.nodes.some(n=>n.id==='mem_full1249'))
 assert.equal(page.total,1)
})

test('stale panel mutations cannot overwrite a newer revision, including a new tombstone', t => {
  const { store, index, backend } = setup(t)
  const first = seed(store, index)
  const second = seed(store, index, { content: '另一条记忆，用于检查批量操作。' })
  const target = { scope: 'project', projectKey: KEY, id: first.id, expectedRevision: first.revision }
  const changed = backend.update({ ...target, patch: { content: '已经由另一个窗口保存的更新内容。' } }).record
  assert.throws(() => backend.restoreRevision({ ...target, revision: first.revision }), /已修改/)
  assert.throws(() => backend.removeMemory(target), /已修改/)
  for (const action of ['tag', 'archive', 'delete']) {
    const result = backend.bulkAction({ ...target, action, tags: ['test'], ids: [second.id, first.id],
      expectedRevisions: { [first.id]: first.revision, [second.id]: second.revision } })
    assert.equal(result.rolledBack, true)
    assert.equal(result.updatedCount, 0)
  }
  const tombstone = backend.removeMemory({ ...target, expectedRevision: changed.revision })
  assert.throws(() => backend.purgeMemory(target), /已修改/)
  assert.throws(() => backend.restoreMemory(target), /已修改/)
  assert.equal(backend.restoreMemory({ ...target, expectedRevision: tombstone.revision }).record.content, changed.content)
})

test('review pagination does not split a conflict group, even across multiple page sizes', async t => {
  const {store, index} = setup(t)
  for (const sizes of [[2,3,4,5,6],[11,2,13,7,3],[25],[12,12],[5,7,2]]) {
    const review = sizes.flatMap((size,i) => Array.from({length:size},(_,j)=>({
      ...seed(store,index,{content:'示例记录编号 '+i+' 备选值 '+j+'。'}),reasons:['conflict'],conflictGroup:i+1
    })))
    const backend = createPanelBackend({store,index,reviews:{read: async()=>({review})}})
    const seen = []
    let previous = 0
    for (let offset=0; offset<review.length;) {
      const page = await backend.memoryReview({reason:'conflict',offset})
      assert.ok(page.items.length)
      assert.equal(page.previousOffset,previous)
      assert.equal(page.pageSize,page.items.length)
      previous = offset
      for (const group of new Set(page.items.map(r=>r.conflictGroup))) {
        assert.equal(page.items.filter(r=>r.conflictGroup===group).length,sizes[group-1])
      }
      seen.push(...page.items.map(r=>r.id))
      offset += page.items.length
    }
    assert.deepEqual(seen,review.map(r=>r.id))
  }
})
