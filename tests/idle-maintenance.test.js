import assert from 'node:assert/strict'
import test from 'node:test'
import { createIdleMaintenance, hostWorkState } from '../host/idle-maintenance.js'

const minute = 60_000
test('actual work and explicit input block idle maintenance, attached agents and parked context do not', () => {
  const agent = { status: 'idle', inbox: { nextTurn: [], nextStep: [{ source: { kind: 'context' } }] } }
  const pending = []
  const ctx = { get: key => key === 'agents' ? { list: () => [agent] } : { getPendingRemoteEvents: () => pending } }
  assert.equal(hostWorkState(ctx), 'idle')
  for (const event of ['user-questions/request', 'approval/request']) {
    pending.push({ event })
    assert.equal(hostWorkState(ctx), 'input')
    pending.pop()
  }
  agent.status = 'running'
  assert.equal(hostWorkState(ctx), 'busy')
  agent.status = 'idle'
  agent.inbox.nextTurn.push({ source: { kind: 'user' } })
  assert.equal(hostWorkState(ctx), 'busy')
  assert.equal(hostWorkState({ get: () => null }), 'unknown')
})

test('15 continuous idle minutes, cooperative yield, daytime catch-up and disabling during a batch', async () => {
  let at = 0, live = 'input', enabled = true, due = true
  let light = 0, heavy = 0
  const day = new Date(2026, 0, 4, 12).getTime()
  const idle = createIdleMaintenance({ state: () => live, enabled: () => enabled,
    now: () => day + at, elapsed: () => at,
    organize: async ready => {
      light++
      if (light === 1) {
        live = 'busy'
        assert.equal(ready(), false)
        await idle.tick()
      }
    },
    heavyDue: () => due, maintain: async ready => {
      heavy++
      if (heavy === 1) { enabled = false; assert.equal(ready(), false) }
      else due = false
    } })
  at = 60 * minute
  await idle.tick()
  assert.equal(idle.status(), 'input')
  live = 'idle'
  await idle.tick()
  at += 15 * minute - 1
  await idle.tick()
  assert.equal(light, 0)
  at++
  await idle.tick()
  assert.equal(light, 1)
  assert.equal(heavy, 0)
  assert.equal(idle.status(), 'busy')
  live = 'idle'
  await idle.tick()
  at += 15 * minute
  await idle.tick()
  assert.equal(light, 2)
  assert.equal(idle.status(), 'deferred')
  at += 15 * minute
  await idle.tick()
  assert.equal(idle.status(), 'disabled')
  enabled = true
  idle.activity()
  await idle.tick()
  assert.equal(heavy, 1)
  at += 30 * minute
  await idle.tick()
  await idle.tick()
  assert.equal(heavy, 2)
  assert.equal(idle.status(), 'done')
  idle.dispose()
  await idle.tick()
  assert.equal(heavy, 2)
})

test('the low-traffic window runs due heavy work after the first 15 minutes', async () => {
  let at = 0, heavy = 0
  const idle = createIdleMaintenance({ state: () => 'idle', enabled: () => true, elapsed: () => at,
    now: () => new Date(2026, 1, 3, 2).getTime(), heavyDue: () => true,
    organize: async () => {}, maintain: async () => { heavy++ } })
  at = 15 * minute
  await idle.tick()
  assert.equal(heavy, 1)
})
