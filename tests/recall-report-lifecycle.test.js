import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../index.js'
import { projectIdentity } from '../host/paths.js'
import { prepareStorage } from '../host/storage-boundary.js'
import { createRecallReportStore } from '../host/recall-reports.js'
import { MemoryStore } from '../host/store.js'

function createHost(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-recall-report-lifecycle-'))
  const instances = []
  t.after(async () => {
    // Stop writers before removing the fixture. Windows may still be closing handles.
    for (const active of instances.reverse()) active.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const home = join(root, 'home')
  const profileContext = { name: 'desktop', home, dir: join(home, 'profiles', 'desktop') }
  mkdirSync(profileContext.dir, { recursive: true })
  const preparedStorage = prepareStorage({ get: name => name === 'profileContext' ? profileContext : undefined }, {})
  const dataRoot = preparedStorage.root
  const store = new MemoryStore({ root: dataRoot }).open()
  const cwdA = join(root, 'project-a'), cwdB = join(root, 'project-b')
  const keyA = projectIdentity(cwdA).key, keyB = projectIdentity(cwdB).key
  store.write({ id: 'mem_session_a', kind: 'fact', scope: 'project', projectKey: keyA,
    sourceRefs: [{ sourceId: 'src_0123456789abcdef01234567', excerpt: '旧会话来源' }],
    content: '青岚快照每天04:20执行，保留47天。', confidence: .95 })
  store.write({ id: 'mem_session_b', kind: 'fact', scope: 'project', projectKey: keyB,
    content: '赤潮快照每天06:15执行，保留63天。', confidence: .95 })

  const sessions = new Map([
    ['session-a', { id: 'session-a', header: { cwd: cwdA } }],
    ['session-b', { id: 'session-b', header: { cwd: cwdB } }],
    ['session-old', { id: 'session-old', header: { cwd: cwdA } }],
  ])
  const liveSessions = new Map()
  let sessionStatCalls = 0
  const start = async (profile = profileContext) => {
    const handlers = {}, effects = []
    let routeReady
    const ready = new Promise(resolve => { routeReady = resolve })
    const webServer = { register(route) { routeReady(route); return () => {} } }
    apply({
      sessions: { get(id) { return liveSessions.get(id) } },
      get: name => name === 'webServer' ? webServer : name === 'profileContext' ? profile :
        name === 'sessionPersistence' ? { async stat(id) { sessionStatCalls++; return sessions.get(id) ?? null } } : undefined,
      on: (name, handler) => { handlers[name] = handler; return () => {} },
      effect: factory => { const dispose = factory(); if (typeof dispose === 'function') effects.push(dispose) },
      logger: { warn() {}, info() {}, debug() {} },
    }, { capture: { enabled: false }, maintenance: { enabled: false }, obsidian: { autoSync: false } })
    const route = await ready
    const panel = async (method, input) => {
      const request = Readable.from([Buffer.from(JSON.stringify({ method, input }))]); request.method = 'POST'
      let response
      await route.handler(request, { writeHead() {}, end(body) { response = JSON.parse(body) } })
      assert.equal(response.ok, true, response.error?.message)
      return response.value
    }
    const prepare = async (sessionId, cwd, messageId, query, seq, trailing = []) => {
      const messages = [{ id: messageId, ...(seq === undefined ? {} : { seq }), role: 'user', source: { kind: 'user' }, content: query }, ...trailing]
      const session = { id: sessionId, header: { cwd } }
      liveSessions.set(sessionId, session)
      const result = await handlers['agent/pre-step']({ agent: { session }, messages },
        async () => ({ kind: 'enter', messages }))
      return { handlers, panel, messages, session, result }
    }
    const dispose = () => { while (effects.length) effects.pop()() }
    const instance = { handlers, panel, prepare, dispose }
    instances.push(instance)
    return instance
  }

  return { root, home, dataRoot, profileIdentity: preparedStorage.identity, cwdA, cwdB, keyA, keyB,
    sessions, liveSessions, get sessionStatCalls() { return sessionStatCalls }, start }
}

function complete(handlers, session, text, sequence) {
  handlers['session/event'](session, { type: 'assistant/message', ...(sequence === undefined ? {} : { seq: sequence }), data: { message: {
    role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text }],
  } } })
  handlers['session/event'](session, { type: 'turn/end', ...(sequence === undefined ? {} : { seq: sequence + 1 }),
    data: { reason: { kind: 'completed' } } })
}

test('property: a late pre-step cannot erase a newer turn’s recall report or usage', async t => {
  const host = createHost(t)
  const running = await host.start()
  const sessionId = 'session-a'
  const session = { id: sessionId, header: { cwd: host.cwdA } }
  host.liveSessions.set(sessionId, session)
  const messages = [{ id: 'old', seq: 2, role: 'user', source: { kind: 'user' }, content: '这段对话没有要查的资料。' }]
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const late = running.handlers['agent/pre-step']({ agent: { session }, messages }, async () => {
    entered.resolve()
    await gate.promise
    return { kind: 'enter', messages }
  })
  try {
    await entered.promise
    const newer = await running.prepare(sessionId, host.cwdA, 'newer', '青岚快照每天几点执行？', 4)
    complete(newer.handlers, newer.session, '每天 04:20。', 5)
    const sample = () => newer.panel('stats', { sessionId, sessionOnly: true })
    const first = await sample()
    assert.ok(first.contextUsage.tokens > 0)
    assert.equal(first.lastRecall.turnKey, 'id:newer')
    gate.resolve()
    await late
    assert.deepEqual(await sample(), first)
  } finally {
    gate.resolve()
    await late
  }
})

test('property: tool-only steps preserve the current user turn’s injection, while a new miss clears it', async t => {
  const host = createHost(t)
  const running = await host.start()
  const sessionId = 'session-a'
  const sample = () => running.panel('stats', { sessionId, sessionOnly: true })
  const blank = { id: 'no-text', role: 'user', source: { kind: 'user' }, content: [] }
  const continuations = [[], [{ role: 'tool', source: { kind: 'tool' }, content: 'ok' }],
    [{ role: 'user', source: { kind: 'runtime-context' }, content: 'Working directory unchanged.' }], [blank]]

  for (const count of [1, 2, 5, 11]) {
    const seq = count * 10
    const turn = await running.prepare(sessionId, host.cwdA, `asked-${count}`, '青岚快照每天几点执行？', seq, [blank])
    const initial = await sample()
    assert.ok(turn.result.messages.some(message => message.source?.kind === 'memory'))
    assert.ok(initial.contextUsage.tokens > 0)
    for (let i = 0; i < count; i++) {
      const messages = continuations[i % continuations.length]
      await turn.handlers['agent/pre-step']({ agent: { session: turn.session }, messages },
        async () => ({ kind: 'enter', messages }))
      assert.deepEqual((await sample()).contextUsage, initial.contextUsage)
    }
    complete(turn.handlers, turn.session, '每天 04:20。', seq + 1)
    const finished = await sample()
    assert.deepEqual(finished.contextUsage, initial.contextUsage)
    assert.equal(finished.lastRecall.turnKey, `id:asked-${count}`)

    const miss = await running.prepare(sessionId, host.cwdA, `miss-${count}`, 'ZYQW-AUX-395', seq + 4)
    assert.equal(miss.result.messages.some(message => message.source?.kind === 'memory'), false)
    complete(miss.handlers, miss.session, '收到。', seq + 5)
    assert.equal((await sample()).contextUsage.tokens, 0)
  }
})

test('a no-save turn can show live evidence without replacing the durable report', async t => {
  const host = createHost(t)
  const running = await host.start()
  const question = '青岚快照每天几点运行？'
  const ordinary = await running.prepare('session-a', host.cwdA, 'allowed', question)
  complete(ordinary.handlers, ordinary.session, '每天 04:20。')
  const allowedUsage = (await running.panel('stats', { sessionId: 'session-a', sessionOnly: true })).contextUsage
  assert.ok(allowedUsage.tokens > 0)
  const reports = createRecallReportStore(host.dataRoot, host.profileIdentity)
  assert.equal(reports.get('session-a', host.keyA)?.turnKey, 'id:allowed')
  const denied = await running.prepare('session-a', host.cwdA, 'do-not-save', question + '不要保存这一轮问答。')
  assert.ok(denied.result.messages.some(message => message.source?.kind === 'memory'))
  complete(denied.handlers, denied.session, '每天 04:20。')
  assert.equal(reports.get('session-a', host.keyA)?.turnKey, 'id:allowed')
  running.dispose()
  const reopened = await host.start()
  assert.deepEqual((await reopened.panel('stats', { sessionId: 'session-a', sessionOnly: true })).contextUsage, allowedUsage)
})

test('completed reports survive restart per cold host session and remain project/profile bound', async t => {
  const host = createHost(t)
  const first = await host.start()
  const beforeUnknownReport = host.sessionStatCalls
  assert.equal((await first.panel('stats', { scope: 'project', sessionId: 'session-old' })).lastRecall, null)
  assert.equal(host.sessionStatCalls, beforeUnknownReport + 1, 'stats resolves the trusted browse default even without a report')
  const a1 = await first.prepare('session-a', host.cwdA, 'a-first', '青岚快照每天几点执行？', 2)
  complete(a1.handlers, a1.session, '青岚快照每天04:20执行。', 2)
  const loadedA = host.liveSessions.get('session-a')
  host.liveSessions.set('session-a', { id: 'session-a', header: { cwd: host.cwdB } })
  const statCallsBeforeMovedRead = host.sessionStatCalls
  const movedSample = await first.panel('stats', { scope: 'project', sessionId: 'session-a' })
  assert.equal(movedSample.lastRecall, null)
  assert.equal(movedSample.contextUsage, null)
  assert.equal(host.sessionStatCalls, statCallsBeforeMovedRead, 'a moved live session overrides its older stored header')
  host.liveSessions.set('session-a', loadedA)
  const b1 = await first.prepare('session-b', host.cwdB, 'b-first', '赤潮快照每天几点执行？', 4)
  complete(b1.handlers, b1.session, '赤潮快照每天06:15执行。', 4)
  const a2 = await first.prepare('session-a', host.cwdA, 'a-second', '青岚快照保留多久？', 6)
  a2.handlers['session/event'](a2.session, { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } })
  const pendingA2 = await a2.panel('stats', { scope: 'project', sessionId: 'session-a' })
  assert.equal(pendingA2.lastRecall.outcome, 'pending')
  assert.equal(pendingA2.lastRecall.questions[0].query.includes('保留多久'), true)
  complete(a2.handlers, a2.session, '青岚快照保留47天。', 6)
  const liveUsage = (await first.panel('stats', { sessionId: 'session-a', sessionOnly: true })).contextUsage
  assert.ok(liveUsage.tokens > 0)
  first.dispose()

  const restarted = await host.start()
  host.liveSessions.clear()
  const noSessionBefore = host.sessionStatCalls
  const noSession = await restarted.panel('stats', { scope: 'project' })
  assert.equal(host.sessionStatCalls, noSessionBefore, 'a stats request without a session skips session persistence')
  assert.ok(noSession.browseableProjectKeys.includes(noSession.currentProjectKey))
  const beforeColdA = host.sessionStatCalls
  const statsA = await restarted.panel('stats', { scope: 'project', sessionId: 'session-a' })
  const reportA = statsA.lastRecall
  assert.deepEqual(statsA.contextUsage, liveUsage)
  assert.equal(statsA.currentProjectKey, host.keyA)
  assert.equal(host.sessionStatCalls, beforeColdA + 1, 'cold stats reads session metadata once for both the default and report')
  const beforeColdB = host.sessionStatCalls
  const statsB = await restarted.panel('stats', { scope: 'project', sessionId: 'session-b' })
  const reportB = statsB.lastRecall
  assert.equal(statsB.currentProjectKey, host.keyB)
  assert.equal(host.sessionStatCalls, beforeColdB + 1, 'the second cold session is also resolved once')
  assert.equal(reportA.questions[0].query.includes('保留多久'), true)
  assert.match(reportA.questions[0].injected[0].text, /47天/u)
  assert.equal(reportA.questions[0].answerCoverage, 'covered')
  assert.equal(reportB.questions[0].query.includes('几点执行'), true)
  assert.match(reportB.questions[0].injected[0].text, /06:15/u)
  assert.equal(reportB.questions[0].answerCoverage, 'covered')
  const fallbackProject = (await restarted.panel('stats', { scope: 'project' })).currentProjectKey
  const unknownSession = await restarted.panel('stats', { scope: 'project', sessionId: 'missing-session', projectKey: host.keyA })
  assert.equal(unknownSession.lastRecall, null)
  assert.equal(unknownSession.currentProjectKey, fallbackProject, 'an unknown session uses the browse fallback, not the client hint')
  assert.equal((await restarted.panel('stats', { scope: 'project', sessionId: 'session-old' })).lastRecall, null)
  assert.equal((await restarted.panel('stats', { scope: 'project', sessionId: 'session-a', projectKey: host.keyB })).lastRecall, null)
  assert.equal((await restarted.panel('stats', { sessionId: 'session-a', projectKey: host.keyB, sessionOnly: true })).contextUsage, null)
  assert.equal((await restarted.panel('stats', { scope: 'project', sessionId: 'session-b', projectKey: host.keyA })).lastRecall, null)

  await restarted.panel('removeMemory', { id: 'mem_session_a', scope: 'project', projectKey: host.keyA })
  assert.equal((await restarted.panel('stats', { scope: 'project', sessionId: 'session-a' })).lastRecall, null)
  assert.ok((await restarted.panel('stats', { scope: 'project', sessionId: 'session-b' })).lastRecall)

  const movedSessionA = { id: 'session-a', header: { cwd: host.cwdB } }
  host.sessions.set('session-a', movedSessionA)
  host.liveSessions.set('session-a', movedSessionA)
  assert.equal((await restarted.panel('stats', { scope: 'project', sessionId: 'session-a' })).lastRecall, null)

  restarted.dispose()
  const restoredSessionA = { id: 'session-a', header: { cwd: host.cwdA } }
  host.sessions.set('session-a', restoredSessionA)
  host.liveSessions.set('session-a', restoredSessionA)
  const afterForgetRestart = await host.start()
  assert.equal((await afterForgetRestart.panel('stats', { scope: 'project', sessionId: 'session-a' })).lastRecall, null)
  assert.ok((await afterForgetRestart.panel('stats', { scope: 'project', sessionId: 'session-b' })).lastRecall)
  afterForgetRestart.dispose()

  const otherProfile = await host.start({ name: 'work', home: host.home, dir: join(host.home, 'profiles', 'work') })
  assert.equal((await otherProfile.panel('stats', { scope: 'project', sessionId: 'session-b' })).lastRecall, null)
})

test('cold report reads fall back to stored session metadata only when no live host session is loaded', async t => {
  const host = createHost(t)
  const first = await host.start()
  const prepared = await first.prepare('session-a', host.cwdA, 'a-report', '青岚快照每天几点执行？', 2)
  complete(prepared.handlers, prepared.session, '青岚快照每天04:20执行。', 2)
  first.dispose()
  host.liveSessions.delete('session-a')

  const restarted = await host.start()
  const beforeColdRead = host.sessionStatCalls
  const report = (await restarted.panel('stats', { scope: 'project', sessionId: 'session-a' })).lastRecall
  assert.equal(report.outcome, 'completed')
  assert.equal(host.sessionStatCalls, beforeColdRead + 1, 'cold authorization resolves persisted metadata')

  host.sessions.set('session-a', { id: 'session-a', header: { cwd: host.cwdB } })
  assert.equal((await restarted.panel('stats', { scope: 'project', sessionId: 'session-a' })).lastRecall, null)
  assert.equal(host.sessionStatCalls, beforeColdRead + 2, 'cold metadata from a moved project rejects the old report')

  host.sessions.delete('session-a')
  assert.equal((await restarted.panel('stats', { scope: 'project', sessionId: 'session-a' })).lastRecall, null)
  assert.equal(host.sessionStatCalls, beforeColdRead + 3, 'a deleted session cannot use its earlier project metadata')
})

test('a cached in-memory report is hidden when another writer persists its revocation', async t => {
  const host = createHost(t)
  const plugin = await host.start()
  const a = await plugin.prepare('session-a', host.cwdA, 'a-report', '青岚快照每天几点执行？', 2)
  complete(a.handlers, a.session, '青岚快照每天04:20执行。', 2)
  const b = await plugin.prepare('session-b', host.cwdB, 'b-report', '赤潮快照每天几点执行？', 4)
  complete(b.handlers, b.session, '赤潮快照每天06:15执行。', 4)
  const revoker = createRecallReportStore(host.dataRoot, host.profileIdentity)
  revoker.invalidateReferences({ recordIds: ['mem_session_a'] })

  assert.equal((await plugin.panel('stats', { scope: 'project', sessionId: 'session-a' })).lastRecall, null)
  assert.ok((await plugin.panel('stats', { scope: 'project', sessionId: 'session-b' })).lastRecall)
})

test('an edited source-backed memory can write a current report that survives a cold read', async t => {
  const host = createHost(t)
  const plugin = await host.start()
  const original = await plugin.prepare('session-a', host.cwdA, 'a-original', '青岚快照每天几点执行？', 2)
  complete(original.handlers, original.session, '青岚快照每天04:20执行，保留47天。', 2)

  const updatedText = '青岚快照新计划每天04:35执行，保留48天。'
  await plugin.panel('update', { id: 'mem_session_a', scope: 'project', projectKey: host.keyA,
    patch: { content: updatedText } })
  const revised = await plugin.prepare('session-a', host.cwdA, 'a-revised', '青岚快照新计划每天几点执行？', 6)
  complete(revised.handlers, revised.session, `${updatedText} 已确认。`, 6)
  plugin.dispose()

  const restarted = await host.start()
  const report = (await restarted.panel('stats', { scope: 'project', sessionId: 'session-a' })).lastRecall
  assert.equal(report?.outcome, 'completed')
  assert.match(report.questions[0].injected[0].text, /04:35/u)
  assert.deepEqual(report.questions[0].injected[0].sourceRefs, [])
  assert.deepEqual(report.questions[0].hits[0].sourceRefs, [])
  assert.ok(report.questions[0].injected[0].text.includes(updatedText), 'the current memory text remains in the report')
})

test('ordinary miss after successful recall stays zero after reopen', async t => {
  const host = createHost(t)
  const active = await host.start()
  const id = 'session-a'
  const read = instance => instance.panel('stats', { sessionId: id, sessionOnly: true })
  const first = await active.prepare(id, host.cwdA, 'lookup', '青岚快照每天几点运行？', 2)
  complete(first.handlers, first.session, '每天 04:20。', 3)
  const before = await read(active)
  const task = await active.prepare(id, host.cwdA, 'routine', '把望远镜用英文写成一个词。', 7)
  complete(task.handlers, task.session, 'Telescope.', 8)
  const live = await read(active)
  active.dispose()
  const cold = await read(await host.start())
  assert.ok(before.contextUsage.tokens > 0)
  assert.equal(live.contextUsage.tokens, 0)
  assert.deepEqual(cold.contextUsage, live.contextUsage)
  assert.equal(cold.lastRecall.turnKey, 'id:lookup')
  const restarted = await host.start()
  const another = await restarted.prepare(id, host.cwdA, 'lookup-again', '青岚快照每天几点运行？', 12)
  complete(another.handlers, another.session, '每天 04:20。', 13)
  const newer = await read(restarted)
  assert.ok(newer.contextUsage.tokens > 0)
  restarted.dispose()
  assert.deepEqual((await read(await host.start())).contextUsage, newer.contextUsage)
})

test('a linked knowledge note can answer the last question in a 46-part turn', async t => {
  const host = createHost(t)
  const active = await host.start()
  const vaultPath = join(host.root, 'vault'), folder = 'Notes', dir = join(vaultPath, folder, 'knowledge')
  mkdirSync(dir, { recursive: true })
  const fact = '银穗归档每天 03:17 执行。'
  writeFileSync(join(dir, 'operations.md'), [
    '---', 'dsh_knowledge: true', 'scope: project', 'projectKey: ' + host.keyA, '---',
    '# 团队工作手册', '## 银穗归档', fact, '',
  ].join('\n'))
  assert.equal((await active.panel('knowledgeSync', { direction: 'import', vaultPath, folder })).imported, 1)
  const tail = '银穗归档每天几点执行？'
  const single = await active.prepare('session-old', host.cwdA, 'single', tail)
  assert.ok(single.result.messages.some(message => message.source?.kind === 'memory'))
  const distractors = Array.from({ length: 45 }, (_, index) => `Where is placeholder unit ${index + 1} installed?`)
  const turn = await active.prepare('session-a', host.cwdA, 'tail', [...distractors, tail].join(' '))
  complete(turn.handlers, turn.session, '银穗归档每天 03:17 执行。')
  const { lastRecall } = await active.panel('stats', { sessionId: 'session-a', sessionOnly: true })
  const slot = lastRecall?.questions?.find(row => row.query.includes('银穗归档'))
  assert.equal(lastRecall.total, 46)
  assert.ok(slot.injected.some(proof => proof.text.includes(fact)))
  assert.equal(slot.answerCoverage, 'covered')
  assert.ok(!lastRecall.deferred.includes(slot.query))
})

test('property: the evidence at the end of a long visible answer is checked, including a later correction', async t => {
  const host = createHost(t)
  const active = await host.start()
  const lookup = '青岚快照每天几点运行？'
  for (const repetitions of [1, 4000]) {
    const id = 'long-answer-' + repetitions
    const turn = await active.prepare(id, host.cwdA, id, lookup)
    complete(turn.handlers, turn.session, '归档说明。'.repeat(repetitions) + '青岚快照每天04:20执行。')
    const { lastRecall } = await active.panel('stats', { sessionId: id, sessionOnly: true })
    assert.equal(lastRecall.questions[0].answerCoverage, 'covered')
  }
  const id = 'long-answer-correction'
  const turn = await active.prepare(id, host.cwdA, id, lookup)
  complete(turn.handlers, turn.session, '青岚快照每天04:20执行。' + '归档说明。'.repeat(4000) + '青岚快照每天03:19执行。')
  const { lastRecall } = await active.panel('stats', { sessionId: id, sessionOnly: true })
  assert.equal(lastRecall.questions[0].answerCoverage, 'unverified')
})

test('a recall report with more than 64 questions survives reopening', async t => {
  const host = createHost(t)
  const active = await host.start()
  const questions = Array.from({ length: 66 }, (_, index) => 'Where is placeholder unit ' + index + ' installed?')
  const id = 'large-recall-report'
  const turn = await active.prepare(id, host.cwdA, id, [...questions, '青岚快照每天几点执行？'].join(' '))
  complete(turn.handlers, turn.session, '青岚快照每天04:20执行。')
  const before = await active.panel('stats', { sessionId: id, sessionOnly: true })
  assert.equal(before.lastRecall.total, 67)
  assert.equal(before.lastRecall.questions.at(-1).answerCoverage, 'covered')
  const beforeUsage = before.contextUsage
  assert.ok(beforeUsage.tokens > 0)
  active.dispose()
  const restarted = await host.start()
  const after = await restarted.panel('stats', { sessionId: id, sessionOnly: true })
  assert.deepEqual(after.contextUsage, beforeUsage)
  assert.equal(after.lastRecall?.total, 67)
  assert.equal(after.lastRecall.questions.at(-1).answerCoverage, 'covered')
})

test('per-session reading and writing are independent, persist and never leak to another chat', async t=>{
  const host=createHost(t), a=await host.start(), sessionId='session-a'
  const policy=patch=>a.panel('sessionMemory',{sessionId,...patch})
  assert.equal((await policy({read:false})).read,false)
  const question='青岚快照每天几点执行？'
  const attempt=async (instance,id)=> {
    const step=await instance.prepare(sessionId,host.cwdA,id,question,1)
    complete(step.handlers,step.session,'每天04:20执行',2)
    return step.result.messages.some(m=>m.source?.plugin==='dsh-memory')
  }
  assert.equal(await attempt(a,'m1'),false)
  assert.equal((await a.panel('sessionMemory',{sessionId:'session-b'})).read,true)
  const b=await host.start()
  assert.equal((await b.panel('sessionMemory',{sessionId})).read,false)
  assert.equal((await b.panel('sessionMemory',{sessionId,read:true,write:false})).write,false)
  assert.equal(await attempt(b,'m2'),true)
  const c=await host.start()
  assert.equal((await c.panel('stats',{sessionId,sessionOnly:true})).lastRecall,null)
  assert.equal((await c.panel('sessionMemory',{sessionId,write:true})).write,true)
  assert.equal(await attempt(c,'m3'),true)
  const d=await host.start()
  assert.equal((await d.panel('stats',{sessionId,sessionOnly:true})).lastRecall?.total,1)
})

test('temporarily disabling retrieval hides the old receipt and restoring retrieval brings it back',async t=>{
  const host = createHost(t)
  const app = await host.start()
  const sessionId = 'session-a'
  const step = await app.prepare(sessionId,host.cwdA,'before_pause','青岚快照每天几点执行？',1)
  complete(step.handlers,step.session,'每天04:20执行',2)
  const get=()=>app.panel('stats',{sessionId,sessionOnly:true})
  const initial=await get()
  assert.ok(initial.lastRecall && initial.contextUsage.tokens>0)
  for(const read of [false,true,false,true]){
    await app.panel('sessionMemory',{sessionId,read})
    const current=await get()
    assert.deepEqual(current.lastRecall,read?initial.lastRecall:null)
    assert.deepEqual(current.contextUsage,read?initial.contextUsage:null)
  }
})
