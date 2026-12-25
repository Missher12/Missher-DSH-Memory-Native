import { parseExtraction } from './extract.js'
import { sourceSentenceBreaks } from './sentences.js'

export const MIN_CONTINUATION_CHARS = 1200
export const MAX_CONTINUATION_DEPTH = 4
export const MAX_COMPLETION_ROUNDS = 2
let graphemes
export function graphemeAt(text, offset) {
  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  return graphemes.segment(text).containing(offset)
}

// Keep a citable sentence in one prompt when possible. Work on a bounded
// window, with room for abbreviation checks and a lookahead after a period.
export function sentenceCut(text, ideal, floor, ceiling) {
  const start = Math.max(floor, ideal - 240)
  const end = Math.min(ceiling, ideal + 240)
  const from = Math.max(0, start - 8)
  let best
  for (const mark of sourceSentenceBreaks(text.slice(from, end + 1))) {
    const cut = from + mark.index + 1
    if (cut < start || cut > end || best != null && Math.abs(cut - ideal) >= Math.abs(best - ideal)) continue
    best = cut
  }
  return best ?? ideal
}

export function emptyCapacityResult(task) {
  return task.callState === 'completed' && !String(task.resultText ?? '').trim() &&
    (['max-tokens', 'length'].includes(task.resultFinishKind) || /输出预算耗尽且无可用文本/u.test(task.reason ?? ''))
}

const routeKey = route => JSON.stringify([route?.provider, route?.model, route?.reasoningEffort])

function originalTurnKey(task, byId) {
  const seen = new Set()
  let root = task
  while (true) {
    seen.add(root.id)
    const parent = byId.get(root.parentTaskId ?? root.recoveryOf ?? root.completionOf)
    if (!parent || seen.has(parent.id) || parent.sessionId !== task.sessionId || parent.projectKey !== task.projectKey) break
    root = parent
  }
  return typeof root.sessionId === 'string' && root.sessionId !== '' && typeof root.turnKey === 'string' && root.turnKey !== ''
    ? JSON.stringify([root.sessionId, root.projectKey, root.turnKey]) : null
}

const newerReceipt = (left, right) => left.task.lastCallAt - right.task.lastCallAt || left.index - right.index

function usableCapacityResult(task) {
  if (task.callState !== 'completed' || task.resultParseFailed === true || !task.resultText) return false
  try {
    const parsed = parseExtraction(task.resultText, task.requestMaxItems)
    return parsed.items.length > 0 || parsed.complete !== false
  } catch {
    return false
  }
}

/** A confirmed empty reply can pause related ranges, not independent turns. */
export function requestOutputCapacity(tasks) {
  const empty = tasks.flatMap((task, index) => Number.isFinite(task.lastCallAt) && emptyCapacityResult(task) ? [{ task, index }] : [])
  const byId = empty.length ? new Map(tasks.filter(task => typeof task.id === 'string').map(task => [task.id, task])) : new Map()
  const fences = new Map()
  const keyFor = (turn, route, providerDefault) => JSON.stringify([turn, route, providerDefault])
  for (const entry of empty) {
    const { task } = entry
    const turn = originalTurnKey(task, byId)
    if (turn === null) continue
    const key = keyFor(turn, routeKey(task.route), task.requestMaxTokens === null)
    const previous = fences.get(key)
    if (!previous || newerReceipt(entry, previous) > 0) fences.set(key, entry)
  }
  const latestUsable = new Map()
  const usableAfter = (route, fence) => {
    if (!latestUsable.has(route)) {
      const recent = tasks.flatMap((task, index) => Number.isFinite(task.lastCallAt) && task.callState === 'completed' &&
        task.resultText && routeKey(task.route) === route ? [{ task, index }] : [])
      recent.sort((left, right) => newerReceipt(right, left))
      latestUsable.set(route, recent.find(entry => usableCapacityResult(entry.task)))
    }
    const usable = latestUsable.get(route)
    return usable !== undefined && newerReceipt(usable, fence) > 0
  }
  return (task, route = task.route) => {
    const maxTokens = task.outputTokenLimit ?? undefined
    if ((maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1)) ||
        (task.singleRequest === true && task.outputTokenLimit === undefined)) return { maxTokens: undefined, blocked: true }
    const providerDefault = maxTokens === undefined
    if (fences.size === 0) return { maxTokens, blocked: false }
    const modelRoute = routeKey(route)
    const fence = fences.get(keyFor(originalTurnKey(task, byId), modelRoute, providerDefault))
    // A null request limit identifies the provider's default. Finite or absent
    // values in older receipts describe the cap previously imposed by the plugin.
    const manualRecovery = task.manual === true && typeof task.recoveryOf === 'string'
    const blocked = fence !== undefined && (providerDefault ? !manualRecovery : maxTokens <= (fence.task.requestMaxTokens ?? 800)) &&
      !usableAfter(modelRoute, fence)
    return { maxTokens, blocked }
  }
}

export function dayKey(ms) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

// Older receipts used UTC dates. Keep their calls on the correct local usage day.
export function receiptDay(day, at, calendar) {
  return calendar !== 'local' && Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day
    ? dayKey(at) : day
}

export function combineSignals(...signals) {
  const active = signals.filter(signal => signal !== null && typeof signal === 'object' &&
    typeof signal.addEventListener === 'function' && typeof signal.aborted === 'boolean')
  if (active.length <= 1) return active[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(active)
  const controller = new AbortController()
  for (const signal of active) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

// Preserve automatic calls separately so a later manual retry cannot erase their usage.
export function automaticBudget(task) {
  if (typeof task.automaticCallDay === 'string' && Number.isInteger(task.automaticCalls)) {
    return { day: receiptDay(task.automaticCallDay, task.automaticCallAt ?? task.lastCallAt, task.budgetReservation?.calendar),
      calls: Math.max(0, task.automaticCalls) }
  }
  return typeof task.lastCallAt === 'number' && !task.explicit && !task.manual
    ? { day: dayKey(task.lastCallAt), calls: 1 }
    : { day: null, calls: 0 }
}

/** Normalize provider usage without inventing zeros for missing fields. */
export function normalizeUsage(value) {
  if (value === null || typeof value !== 'object') return null
  const pick = (...names) => {
    for (const name of names) {
      const candidate = value[name]
      if (Number.isInteger(candidate) && candidate >= 0) return candidate
    }
    return undefined
  }
  const input = pick('inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens')
  const output = pick('outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens')
  const total = pick('totalTokens', 'total_tokens')
  if (input === undefined && output === undefined && total === undefined) return null
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(total === undefined ? {} : { totalTokens: total }),
  }
}

/** Split a task's covered source ranges into two contiguous children. */
export function splitRanges(entries, textOf = () => undefined, align = true) {
  const total = entries.reduce((sum, entry) => sum + (entry.to - entry.from), 0)
  if (total < MIN_CONTINUATION_CHARS * 2) return null
  let target = Math.floor(total / 2)
  let start = 0
  for (const entry of entries) {
    const end = start + entry.to - entry.from
    if (target <= end) {
      if (target > start && target < end) {
        const text = textOf(entry)
        let offset = entry.from + target - start
        if (align && typeof text === 'string') {
          offset = sentenceCut(text, offset,
            entry.from + Math.max(0, MIN_CONTINUATION_CHARS - start),
            Math.min(entry.to, entry.from + total - MIN_CONTINUATION_CHARS - start))
          target = start + offset - entry.from
        }
        const cluster = typeof text === 'string' ? graphemeAt(text, offset) : undefined
        if (cluster && cluster.index < offset) {
          const candidates = [cluster.index, cluster.index + cluster.segment.length]
            .filter(index => index >= entry.from && index <= entry.to)
            .map(index => start + index - entry.from)
            .filter(index => index >= MIN_CONTINUATION_CHARS && total - index >= MIN_CONTINUATION_CHARS)
            .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))
          if (candidates.length === 0) return null
          target = candidates[0]
        }
      }
      break
    }
    start = end
  }
  const left = []
  const right = []
  let seen = 0
  for (const entry of entries) {
    const cut = Math.max(entry.from, Math.min(entry.to, entry.from + target - seen))
    if (cut > entry.from) left.push({ ...entry, to: cut })
    if (cut < entry.to) right.push({ ...entry, from: cut })
    seen += entry.to - entry.from
  }
  if (left.length === 0 || right.length === 0) return null
  return [left, right]
}
