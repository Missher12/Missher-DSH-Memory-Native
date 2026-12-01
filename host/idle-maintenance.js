const MINUTE = 60_000
const IDLE_DELAY = 15 * MINUTE

// Same passive signals as the rc.4/rc.5 Session controller. An attached idle
// agent and parked context messages do not require the user's attention.
export function hostWorkState(ctx) {
  try {
    const agents = ctx.get('agents').list()
    const pending = ctx.get('typertGateway').getPendingRemoteEvents()
    if (pending.some(item => ['approval/request', 'user-questions/request'].includes(item.event))) return 'input'
    if (agents.some(agent => agent.status === 'running' || agent.inbox.nextTurn.length ||
        agent.inbox.nextStep.some(message => message.source?.kind === 'user'))) return 'busy'
    return 'idle'
  } catch { return 'unknown' }
}

// Both clocks are deliberate: elapsed idle time is monotone, while the local
// low-traffic window and persisted maintenance time use wall time.
export function createIdleMaintenance({ state, enabled, organize, needsOrganization = () => false, maintain, heavyDue,
  prepareOriginals, now = Date.now, elapsed = () => performance.now(), logger }) {
  let quietSince = elapsed(), organized = false, running = false, disposed = false
  let phase = 'waiting', retryAt = 0, wasBusy = false
  function activity() {
    quietSince = elapsed()
    organized = false
    if (!disposed) phase = 'waiting'
  }
  function ready() {
    if (disposed || !enabled()) { phase = 'disabled'; return false }
    const live = state()
    if (live !== 'idle') { activity(); wasBusy = true; phase = live; return false }
    if (wasBusy) { activity(); wasBusy = false }
    if (elapsed() - quietSince < IDLE_DELAY) { phase = 'waiting'; return false }
    return true
  }
  async function tick() {
    if (running || !ready() || elapsed() < retryAt) return
    running = true
    try {
      if (!organized || needsOrganization()) {
        phase = 'organizing'
        await organize(ready)
        if (!ready()) return
        organized = true
      }
      if (prepareOriginals) {
        phase = 'indexing-originals'
        await prepareOriginals(ready)
        if (!ready()) return
      }
      const at = now()
      if (heavyDue(at)) {
        if (new Date(at).getHours() >= 6 && elapsed() - quietSince < 2 * IDLE_DELAY) {
          phase = 'deferred'
          return
        }
        phase = 'maintaining'
        await maintain(ready)
        if (!ready()) return
      }
      phase = 'done'
    } catch (error) {
      if (error?.code !== 'maintenance-paused') {
        organized = false
        phase = 'failed'
        retryAt = elapsed() + 5 * MINUTE
        logger?.warn?.('[dsh-memory] idle maintenance failed: ' + (error?.message ?? String(error)))
      }
    } finally { running = false }
  }
  return { tick, activity, status: () => enabled() ? phase : 'disabled', dispose() { disposed = true } }
}

export function checkMaintenance(shouldContinue) {
  if (shouldContinue && !shouldContinue()) {
    throw Object.assign(new Error('空闲整理已暂停。'), { code: 'maintenance-paused' })
  }
}
