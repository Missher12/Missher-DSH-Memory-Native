/**
 * Automatic capture pipeline with a durable source/task journal.
 *
 * Every allowed user/assistant message is written to `capture/sources` before it
 * can be lost; each extraction segment becomes a persistent task keyed by a
 * deterministic id. Long turns are split without truncating or dropping text,
 * and every segment gets its own task and request receipt.
 *
 * A model request is marked `requested` before it is sent and `completed` only
 * after a terminal chunk; a crash or transport error in between becomes
 * `unknown` and is never retried automatically. Tasks are applied with evidence
 * refs and a `captureKey`, so replaying a task cannot duplicate a memory.
 *
 * @module dsh-memory/host/capture
 */

import { captureTimings } from './memory-insights.js'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { MAX_MEMORIES_PER_PASS, buildExtractionPrompt, parseExtraction } from './extract.js'
import {
  CAPTURE_DIR,
  SOURCE_DIR,
  captureAuthority,
  captureResultUnconfirmed,
  claimCaptureTask,
  discardTurnSources,
  captureLedgerVersion,
  captureStorageStatus,
  compressCaptureSources,
  compressCaptureSourcesInBatches,
  captureTaskIdOf,
  compactCaptureLedgers,
  countCaptureTasks,
  readCapturePanelJournals,
  readCaptureTasks,
  readCaptureTaskJournal,
  readTurnIntakes,
  NO_SAVE_REASON,
  prepareCaptureRecovery,
  reconcileReplacements,
  saveSource,
  saveTurnSources,
  readSource,
  sourceIdOf,
  canReadSource,
  turnIdOf,
  updateCaptureTask,
  updateTurnIntake,
  writeCaptureTask,
  writeTurnIntake,
} from './capture-journal.js'
import { isValidProjectKey, projectIdentity } from './paths.js'
import { estimateTokens } from './recall.js'
import { looksSensitive } from './records.js'
import { analyzeUserMessageControls, explicitRememberText, isBareRemember, sessionBodyOffset } from './user-controls.js'
import { grantSourceRecall, hasSourceRecallGrant } from './source-passages.js'
import { readRecallSelection, readRecallSelections, recallSelectionBatchId, recallSelectionId, writeRecallSelection } from './recall-journal.js'
import { parseRecallSelectionResponse, planRecallSelectionBatches, recallSelectionKey, recallSelectionSlotDigest,
  skippedSelection } from './recall-selection.js'
import { modelWindowFor, modelInfoFor, requestContextOf } from './context-budget.js'
import { MAX_CONTINUATION_DEPTH, MAX_COMPLETION_ROUNDS,
  emptyCapacityResult, requestOutputCapacity, dayKey, receiptDay, combineSignals, automaticBudget,
  graphemeAt, normalizeUsage, sentenceCut, splitRanges } from './capture-budget.js'
import { EXPLICIT_MEMORY_PATTERN, isOrdinaryDecision, memoryOptOut, sourceLabel, isDirectUserSource, isModelEvidenceSource, sourceIdLine } from './capture-evidence.js'
import { CaptureApplyCoordinator } from './capture-apply.js'
import { CaptureSourceFootprint } from './capture-source-footprint.js'
import { repairPlan, repairRoute, modelUnavailable } from './capture-repair.js'
import { ReceiptReview } from './recovery.js'
import { sourceEventTime } from './source-time.js'

const SENSITIVE_REASON = '本轮含疑似凭据，未保存原文或请求提炼'
const LOW_EFFORT_ORDER = ['off', 'none', 'minimal', 'low']
// Only optional gap filling on the Dot chat path is interactive. Keep the full
// selector for history, personal facts, relationships and time-scoped questions.
// Never change the session selection or the background extraction route.
const DOT_SELECTION_MS = 2000
const historyQuestion = /记得|记忆|回忆|还记|记过|之前|以前|先前|此前|上(?:回|次|周|月)|昨天|昨日|当时|原来|过去|历史|曾经|刚才|提过|说过|提到|约定|决定|偏好|习惯|喜欢|我的|我们|家人|生日|住址|联系方式|[我你他她]叫|查记录|追溯|\b(?:recall|remember|history|prior|previous(?:ly)?|yesterday|last|my|our|did (?:i|we)|used to|preference)\b/iu
const conversationRequest = /^(?:收到了?|谢谢|嗯|好|好的|行|可以)(?:就好|了)?[。！! ]*$|帮(?:我|忙)|能不能|能否|你(?:可以|会|能|有|什么|是|在|支持)|支持.{0,8}(?:吗|么)|网页|浏览器|怎么用|\b(?:can you|could you|help me|can i|how do i)\b/iu
export function optionalDotLookup(input) {
  return input.session?.header?.agentPreset === 'dot' && conversationRequest.test(input.query) &&
    !historyQuestion.test(input.query) &&
    !input.slots?.some(plan => plan.requiresRelationTrace || plan.stateField || plan.quantity ||
      plan.personalQuestion || (plan.timeIntent && plan.timeIntent.kind !== 'current') ||
      historyQuestion.test(plan.query))
}
const MODEL_FINISHES = new Set(['stop', 'max-tokens', 'length', 'tool-calls'])
const TRANSIENT_IO = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'EAGAIN', 'EINTR', 'ETXTBSY', 'memory-lock-in-use'])
const RECOVERABLE_IO = new Set([...TRANSIENT_IO, 'EACCES', 'ENOSPC', 'EDQUOT', 'EROFS', 'EPERM'])

// Only for idempotent local changes. Never pass a model or network operation.
async function localWrite(operation, recovered, code = 'receipt-saved') {
  try { return operation() } catch (error) {
    if (!TRANSIENT_IO.has(error?.code)) throw error
    await delay(80)
    const result = operation()
    if (result !== null && result !== false) recovered(code)
    return result
  }
}

// Break a stalled stream even when the adapter ignores the abort signal.
// This timer measures idle time only. Interactive Dot requests also carry a total deadline.
async function* watchStream(stream, signal, timerController, idleMs) {
  const iterator = stream[Symbol.asyncIterator]?.() ?? stream[Symbol.iterator]()
  const idle = Object.assign(new Error('model stream idle'), { code: 'STREAM_IDLE' })
  let end = false, finished = false, deadline = performance.now() + idleMs
  let timer = setTimeout(() => timerController.abort(idle), idleMs)
  try {
    for (;;) {
      if (performance.now() >= deadline) timerController.abort(idle)
      signal.throwIfAborted()
      let stop
      const stopped = new Promise((_, reject) => {
        stop = () => reject(signal.reason)
        signal.addEventListener('abort', stop, { once: true })
      })
      let row
      try { row = await Promise.race([stopped, iterator.next()]) }
      finally { signal.removeEventListener('abort', stop) }
      if (row.done) { end = true; return }
      const chunk = row.value
      if (!finished && chunk.type === 'finish' && MODEL_FINISHES.has(chunk.reason?.kind)) {
        // Collect late accounting, but a wedged cleanup cannot discard a confirmed answer.
        finished = true
        clearTimeout(timer)
        const grace = Math.min(idleMs, 3000)
        deadline = performance.now() + grace
        timer = setTimeout(() => timerController.abort(idle), grace)
      } else if (!finished && ['text-delta', 'reasoning-delta'].includes(chunk.type) && chunk.text) {
        deadline = performance.now() + idleMs
        timer.refresh()
      }
      yield chunk
    }
  } finally {
    clearTimeout(timer)
    if (!end) void Promise.resolve().then(() => iterator.return?.()).catch(() => {})
  }
}

function matchesSourceRange(task, source, ref) {
  return source.sessionId === task.sessionId && (!source.projectKey || source.projectKey === task.projectKey) &&
    Number.isSafeInteger(ref.from) && Number.isSafeInteger(ref.to) && ref.from >= 0 &&
    ref.to > ref.from && ref.to <= source.text.length
}

function summarizeRecallBatches(batches, batchCount) {
  const first = batches[0]
  if (batchCount === 1) return first
  const usage = {}
  for (const batch of batches) for (const [key, value] of Object.entries(normalizeUsage(batch.usage) ?? {})) {
    usage[key] = (usage[key] ?? 0) + value
  }
  const complete = batches.length === batchCount && batches.every(batch => batch.state === 'completed')
  const useful = batches.some(batch => batch.selectionRefs?.length > 0)
  const unknown = batches.some(batch => ['requested', 'unknown'].includes(batch.callState))
  const anyCompleted = batches.some(batch => batch.callState === 'completed')
  const state = complete ? 'completed' : useful ? 'partial' : unknown ? 'unknown' : anyCompleted ? 'failed' : 'not-sent'
  const statusReason = batches.find(batch => batch.reason)?.reason ??
    (unknown ? '部分查证请求还没有可用回执' : '补充查证仍有未发送批次，已有回执已保留')
  const usageKnown = Object.keys(usage).length > 0
  const someUsageMissing = usageKnown && batches.some(batch => batch.callState !== 'not-sent' && batch.usage == null)
  return { ...first, batches, state, callState: anyCompleted ? 'completed' : unknown ? 'unknown' : 'not-sent',
    reasonCode: batches.find(batch => batch.reasonCode)?.reasonCode ?? (batches.length < batchCount ? 'batch-interrupted' : null),
    promptTokens: batches.reduce((total, batch) => total + (batch.callState === 'not-sent' ? 0 : batch.promptTokens ?? 0), 0),
    usage: usageKnown ? usage : null, ...(someUsageMissing ? { someUsageMissing:true } : {}),
    reason: [complete ? null : statusReason, someUsageMissing ? '显示的 Token 仅包含已确认用量的批次' : null].filter(Boolean).join('。') || null }
}

function readRecallBatchGroup(root, turnId, previous, slotCount) {
  const first = !previous || previous.callState === 'requested'
    ? { ...previous, state: 'unknown', callState: 'unknown', reasonCode:'receipt-unknown',
      reason: '上次选择请求已发送但没有可用回执；不会自动重试' }
    : { ...previous, state: previous.state ?? previous.callState }
  const batchCount = Number.isSafeInteger(first.batchCount) ? Math.max(1, Math.min(slotCount, first.batchCount)) : 1
  const batches = [first]
  for (let index = 1; index < batchCount; index++) {
    const batch = readRecallSelection(root, recallSelectionBatchId(turnId, index))
    if (batch) batches.push(batch)
  }
  return { ...summarizeRecallBatches(batches, batchCount), reused: true }
}

function continuationRanges(task, entries, root) {
  return (task.depth ?? 0) >= MAX_CONTINUATION_DEPTH ? null :
    splitRanges(entries, entry => entry.source?.text ?? readSource(root, entry.sourceId)?.text, task.segment?.aligned === true)
}

function completionDepth(task, byId) {
  let depth = task.completionDepth ?? 0
  if (task.completionBudgetVersion === 1 || depth === 0) return depth
  // Old builds counted empty responses as completion rounds.
  const seen = new Set()
  let parent = byId.get(task.parentTaskId)
  while (parent?.completionOf && !seen.has(parent.id)) {
    seen.add(parent.id)
    if (emptyCapacityResult(parent)) depth = Math.max(0, depth - 1)
    parent = byId.get(parent.parentTaskId)
  }
  return depth
}

const RECOVERABLE_TASK_STATES = new Set(['partial', 'failed', 'pending', 'unknown'])
const UNKNOWN_EXTRACTION_REASON = '模型提取结果未知，请核对请求后再重试'
const OUTPUT_CAPACITY_WAIT = '同一轮的前段没有返回可用正文，后续分段等待恢复'

function diagnosticToken(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_.:/-]{0,159}$/iu.test(value) &&
    !looksSensitive(value) ? value : undefined
}

function failureDiagnostics(failure) {
  const status = failure?.status
  return {
    resultFailureCode: diagnosticToken(failure?.code),
    resultHttpStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
    resultRequestId: diagnosticToken(failure?.requestId),
  }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

const isNativeUserInput = message => message?.role === 'user' && message.source?.kind === 'user' &&
  typeof message.id === 'string' && message.id !== ''

/** Resolve the immediate admitted user message using the authoritative session order. */
export function precedingUserSourceId(session, ref) {
  const { sessionId, messageId, eventSeq, sourceId } = ref
  const boundary = session.inheritedEventCount
  if (session.id !== sessionId || typeof session.eventAt !== 'function' || !Number.isSafeInteger(boundary) ||
      !Number.isSafeInteger(eventSeq) || eventSeq <= boundary) return null
  const idFor = message => sourceIdOf({ sessionId, messageId: message.id, role: 'user', text: textOfContent(message.content) })
  const current = session.eventAt(eventSeq)
  if (current?.type !== 'user/message' || current.seq !== eventSeq || !isNativeUserInput(current.data) ||
      current.data.id !== messageId || idFor(current.data) !== sourceId) return null
  // Count native events, including user turns the memory layer never saved.
  for (let seq = eventSeq - 1; seq >= Math.max(boundary, eventSeq - 4096); seq--) {
    const event = session.eventAt(seq)
    if (!event || event.seq !== seq) return null
    if (event.type !== 'user/message') continue
    if (isNativeUserInput(event.data)) return idFor(event.data)
    // The host commits these context messages using the user role. Only
    // skip known synthetic kinds; a real omitted user input is a boundary.
    if (event.data?.source?.kind !== 'runtime-context' && event.data?.source?.kind !== 'memory') return null
  }
  return null
}

function previousUserInput(observation, event, command) {
  const events = observation.events
  const first = observation.inheritedEventCount
  const eligible = message => isNativeUserInput(message) && message.id !== command.id &&
    !isBareRemember(textOfContent(message.content))
  if (event.seq < first) return null
  let submission = event.type === 'agent/inbox/spliced' ? event : null
  if (submission === null) {
    for (let seq = event.seq - 1; seq >= first; seq--) {
      const row = events[seq]
      if (row?.type === 'agent/inbox/spliced' && row.data.inserted.some(message => message.id === command.id)) {
        submission = row
        break
      }
    }
  }
  let admitted = null
  for (let seq = submission?.seq ?? event.seq - 1; seq >= first; seq--) {
    const row = events[seq]
    if (submission && row?.type === 'agent/inbox/spliced') {
      const inserted = row.data.inserted
      const end = seq === submission.seq ? inserted.findIndex(message => message.id === command.id) : inserted.length
      for (let index = end - 1; index >= 0; index--) {
        if (eligible(inserted[index])) return { ...row, data: inserted[index] }
      }
    }
    if (admitted === null && row?.type === 'user/message' && eligible(row.data)) admitted = row
  }
  return admitted
}

export function segmentSources(root, sources, maxChars, align = true) {
  const limit = Math.max(1000, Number.isInteger(maxChars) ? maxChars : 8000)
  const segments = []
  let current = []
  let size = 0
  const flush = () => {
    if (current.length > 0) {
      segments.push(current)
      current = []
      size = 0
    }
  }
  for (const ref of sources) {
    const source = readSource(root, ref.sourceId)
    if (source === null) continue
    let offset = 0
    while (offset < source.text.length) {
      if (align && size && limit - size - 64 < Math.min(500, source.text.length - offset)) flush()
      const room = Math.max(500, limit - size - 64)
      let end = Math.min(source.text.length, offset + room)
      if (end < source.text.length) {
        if (align) end = sentenceCut(source.text, end, offset + 1, end)
        else {
          // A partially journaled turn must reproduce its pre-upgrade ranges.
          const newline = source.text.lastIndexOf('\n', end)
          if (newline > offset + 100) end = newline + 1
        }
        const cluster = graphemeAt(source.text, end)
        if (cluster && cluster.index < end) {
          if (cluster.index > offset) end = cluster.index
          // An unbounded combining sequence can exceed the whole segment.
          // Respect the size bound, while still never cutting a code point.
          else if (source.text.codePointAt(end - 1) > 0xffff) end--
        }
      }
      const entry = {
        sourceId: source.id,
        sessionId: source.sessionId,
        messageId: source.messageId ?? null,
        role: source.role,
        at: source.at,
        from: offset,
        to: end,
        text: source.text.slice(offset, end),
      }
      const lineChars = sourceIdLine(entry).length + 2
      if (current.length > 0 && size + lineChars > limit) flush()
      current.push(entry)
      size += lineChars
      offset = end
    }
  }
  flush()
  return segments
}

export class CapturePipeline {
  #store
  #index
  #config
  #ctx
  #clock
  #onWrite
  #logger
  #onExtraction
  #onUsage
  #streamIdleMs
  #review = new ReceiptReview()
  #startupWrites = new Map()
  #recovered
  #applyCoordinator
  #sourceFootprint
  #panelSnapshot = null
  #buffers = new Map()
  #canWrite
  #allowsHistory
  #remembering = new WeakMap()
  #queuedUserTimes = new WeakMap()
  #queue = Promise.resolve()
  #draining = null
  #resuming = null
  #repairTimer = null
  #nextRepair = 0
  #selectionCalls = new Map()
  #singleRequests = new Set()
  #callsToday = 0
  #day = ''
  #disposed = false
  #activeClaim = null
  #abort = new AbortController()

  constructor(options) {
    this.#canWrite = options.canWrite ?? (()=>true)
    this.#allowsHistory = options.allowsHistory ?? (()=>true)
    this.#store = options.store
    this.#index = options.index
    this.#config = options.config
    this.#ctx = options.ctx
    this.#clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
    this.#onWrite = typeof options.onWrite === 'function' ? options.onWrite : () => {}
    this.#logger = options.logger
    this.#streamIdleMs = options.streamIdleMs ?? 180_000
    this.#recovered = options.onRecovery ?? (() => {})
    this.#onExtraction = typeof options.onExtraction === 'function' ? options.onExtraction : () => {}
    this.#onUsage = typeof options.onUsage === 'function' ? options.onUsage : () => {}
    this.#applyCoordinator = new CaptureApplyCoordinator({ store: this.#store, index: this.#index,
      config: this.#config, clock: this.#clock, logger: this.#logger })
    const root = this.#store?.root
    if (typeof root === 'string' && root !== '') {
      this.#sourceFootprint = new CaptureSourceFootprint(join(root, CAPTURE_DIR, SOURCE_DIR))
      const recovery = prepareCaptureRecovery(root)
      const reconciled = reconcileReplacements(root, this.#store, this.#clock())
      for (const record of reconciled) this.#index.upsert(record)
      if (reconciled.length) this.#recovered('replacement-restored', reconciled.length)
      const today = dayKey(this.#clock())
      this.#day = today
      const extractionCalls = recovery.latest().reduce((total, task) => {
        if (task.status === 'failed' && task.localWriteFailed && !task.localRepair) {
          this.#startupWrites.set(task.id, task.revision)
        }
        const usage = automaticBudget(task)
        return total + (usage.day === today ? usage.calls : 0)
      }, 0)
      const receipts = readRecallSelections(root, today)
      this.#review = new ReceiptReview(receipts, this.#clock)
      const recallCalls = receipts.reduce((total, task) => {
        const reservation = task.budgetReservation
        const day = receiptDay(reservation?.day ?? task.automaticCallDay ?? null, reservation?.at ?? task.requestedAt, reservation?.calendar)
        const calls = Number.isInteger(reservation?.calls) ? reservation.calls :
          Number.isInteger(task.automaticCalls) ? task.automaticCalls : 0
        if (reservation?.state === 'released' || task.callState === 'not-sent') return total
        return total + (day === today ? Math.max(0, calls) : 0)
      }, 0)
      this.#callsToday = extractionCalls + recallCalls
    }
  }

  setConfig(config) {
    if (config !== null && typeof config === 'object') {
      const changed = config.capture.enabled !== this.#config.capture.enabled ||
        config.capture.automatic !== this.#config.capture.automatic
      this.#panelSnapshot = null
      clearTimeout(this.#repairTimer)
      this.#config = config
      this.#applyCoordinator.setConfig(config)
      if (changed) this.#scheduleDrain()
    }
  }

  /** Journal evidence selection for a real user turn before sending each batch. */
  async selectRecall(input = {}) {
    const root = this.#store?.root
    const sessionId = typeof input.session?.id === 'string' ? input.session.id : ''
    const id = recallSelectionId(sessionId, input.turnKey)
    if (typeof root !== 'string' || !root || id === null) return skippedSelection('missing-identity')
    if (looksSensitive(input.query) || analyzeUserMessageControls(input.query).noSaveDirective) return skippedSelection('privacy')
    const inflight = this.#selectionCalls.get(id)
    if (inflight) return inflight
    const request = this.#selectRecallTurn(root, id, input)
    this.#selectionCalls.set(id, request)
    try {
      return await request
    } finally {
      if (this.#selectionCalls.get(id) === request) this.#selectionCalls.delete(id)
    }
  }

  async #selectRecallTurn(root, id, input) {
    const slots = Array.isArray(input.slots) ? input.slots : []
    const reuse = previous => readRecallBatchGroup(root, id, previous, slots.length)
    const previous = readRecallSelection(root, id)
    if (previous !== null) return reuse(previous)
    // A timer alone cannot prevent a late request when local work occupies the event loop.
    const now = performance.now()
    const deadline = optionalDotLookup(input)
      ? Math.min(now + DOT_SELECTION_MS, Number.isFinite(input.lookupStart) ? input.lookupStart + 2250 : Infinity)
      : Infinity
    const budget = Number.isFinite(deadline) ? AbortSignal.timeout(Math.max(0, Math.ceil(deadline - now))) : undefined
    const signal = combineSignals(input.signal, budget)
    const expired = () => budget && (budget.aborted || performance.now() >= deadline)
    const canContinue = () => !this.#disposed && !signal?.aborted && !expired() && input.canContinue?.() !== false
    const stopped = () => !input.signal?.aborted && expired()
      ? skippedSelection('selection-timeout', { reason: '本轮补查等待时间已到，未发送请求，保留本地检索结果' })
      : skippedSelection('cancelled')
    const candidates = Array.isArray(input.candidates) ? input.candidates : []

    if (!canContinue()) return stopped()
    if (!slots.length) return skippedSelection('no-questions')
    if (!candidates.length) return skippedSelection('no-candidates')
    if (this.#config.capture.automatic === false) return skippedSelection('automatic-paused')

    let route
    try { route = await this.#resolveRecallRoute(input.session, input.modelSelection) } catch { route = undefined }
    const llm = this.#getLlm()
    if (!canContinue()) return stopped()
    if (route === undefined) return skippedSelection('route-unavailable')
    if (typeof llm?.stream !== 'function') return skippedSelection('service-unavailable')
    const configured = this.#config.extraction.maxInputTokens
    const lookupSignal = combineSignals(this.#abort.signal, signal)
    let info
    if (budget && !LOW_EFFORT_ORDER.includes(route.reasoningEffort)) {
      info = await modelInfoFor(llm, route, lookupSignal)
      const offered = new Set(Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts.map(effort => effort?.id) : [])
      const picked = LOW_EFFORT_ORDER.find(id => offered.has(id))
      if (picked) route = { ...route, reasoningEffort: picked }
    }
    const context = requestContextOf(input.session)
    const window = await modelWindowFor(this.#ctx, route, context, lookupSignal, info)
    const promptLimit = window === null ? configured : Math.min(configured, window - Math.ceil(window / 4))
    const { batches, deferredSlots, omitted } = planRecallSelectionBatches({
      query: input.query, slots, candidates, maxInputTokens: promptLimit,
    })
    if (!canContinue()) return stopped()
    if (!batches.length) return skippedSelection(omitted.find(row => row.slot === deferredSlots[0])?.code ??
      omitted[0]?.code ?? 'no-candidates', { route, deferredSlots, omitted })
    const recordsById = new Map(candidates.filter(Boolean).map(item => {
      const record = item.record ?? item
      return [record.id, record]
    }))
    const receipts = []
    // Only the writer that claims the first batch may send the rest. A repeat
    // reads this run's receipts, including earlier usable partial results.
    for (const [index, { start, built }] of batches.entries()) {
      if (!canContinue()) break
      const result = await this.#selectRecallBatch(root, recallSelectionBatchId(id, index), route, built,
        recordsById, signal, canContinue, budget, stopped, { slotStart: start, slotCount: built.slots.length,
          ...(index === 0 ? { batchCount: batches.length } : {}) })
      if (result.reused) {
        if (index === 0) return reuse(readRecallSelection(root, id))
        break
      }
      receipts.push(result)
      if (result.callState === 'not-sent') break
    }
    if (!receipts.length) return { ...stopped(), route }
    const summary = summarizeRecallBatches(receipts, batches.length)
    if (!omitted.length) return summary
    return { ...summary, omitted, deferredSlots }
  }

  async #selectRecallBatch(root, id, route, built, recordsById, signal, canContinue, budget, stopped, selectionRange) {
    const maxTokens = budget ? Math.min(2048, 512 + 384 * built.slots.length) : undefined
    const reservation = this.#trackAutomaticCall(built.promptTokens, maxTokens)
    const requested = {
      id, state: 'requested', callState: 'requested', route, requestedAt: this.#clock(),
      promptTokens: built.promptTokens,
      budgetReservation: { ...reservation, state: 'reserved' },
      slotDigest: recallSelectionSlotDigest(built.slots),
      candidateRefs: [...new Map(built.candidates.map(({ id, revision }) => [id, { id, revision }])).values()],
      ...selectionRange,
    }
    try {
      if (!writeRecallSelection(root, requested, { createOnly: true })) {
        this.#releaseCall(reservation)
        return { reused: true }
      }
      this.#review.observe(requested)
    } catch {
      this.#releaseCall(reservation)
      return skippedSelection('journal-unavailable', { route, promptTokens: built.promptTokens })
    }
    const cancelBeforeSend = () => {
      this.#releaseCall(reservation)
      const { reasonCode, reason } = stopped()
      const receipt = {
        ...requested, state: 'not-sent', callState: 'not-sent', completedAt: this.#clock(), usage: null,
        budgetReservation: { ...requested.budgetReservation, state: 'released', calls: 0 },
        reasonCode, reason,
      }
      writeRecallSelection(root, receipt)
      this.#review.observe(receipt)
      return receipt
    }
    if (!canContinue()) return cancelBeforeSend()
    let result
    let failure
    try {
      result = await this.#collect(route, built.prompt, { signal, maxTokens })
    } catch (error) {
      if (error?.notSent === true) return cancelBeforeSend()
      failure = error
    }
    const confirmed = result !== undefined || failure?.completed === true
    const finishKind = result?.finishKind ?? failure?.finishKind ?? null
    const usage = normalizeUsage(result?.usage ?? failure?.usage)
    const parsed = parseRecallSelectionResponse(result?.text, built.slots, built.candidates)
    const selectionRefs = parsed.selections.flatMap(selection => {
      const { slot, id, revision, quote } = selection
      const record = recordsById.get(id)
      const start = String(record?.content ?? '').indexOf(quote)
      return start < 0 ? [] : [{ slot, id, revision, scope: record.scope, projectKey: record.projectKey ?? null,
        start, length: quote.length, digest: recallSelectionKey(selection) }]
    })
    let state = 'unknown'
    let reason = '模型选择回执未知；不会自动重试'
    if (!confirmed && budget?.aborted) reason = '本轮补查超时，保留本地检索结果，不自动重试'
    if (confirmed) {
      const complete = result?.finishKind === 'stop' && parsed.complete && selectionRefs.length === parsed.selections.length
      if (complete) {
        state = 'completed'
        reason = null
      } else if (selectionRefs.length > 0) {
        state = 'partial'
        reason = '已保留可核验的证据，其余部分未完成；不会自动重试'
      } else {
        state = 'failed'
        reason = finishKind === 'length' || finishKind === 'max-tokens'
          ? '模型达到本次输出上限，未返回可核验的证据；不会自动重试'
          : '模型已结束但选择输出不可用；不会自动重试'
      }
    }
    const completedAt = confirmed ? this.#clock() : null
    const receipt = {
      ...requested, state, callState: confirmed ? 'completed' : 'unknown', selectionRefs, finishKind, usage, completedAt, reason,
      ...(!confirmed ? { reasonCode: failure?.failureDiagnostics?.resultFailureCode === 'STREAM_IDLE'
        ? 'stream-idle' : budget?.aborted ? 'selection-timeout' : signal?.aborted ? 'interrupted' : 'receipt-unknown' } : {}),
      ...(confirmed && state !== 'completed' ? { reasonCode: ['length','max-tokens'].includes(finishKind)
        ? 'output-truncated' : state === 'partial' ? 'partial-evidence' : 'invalid-output' } : {}),
      ...(parsed.repaired ? { repaired: true } : {}),
      budgetReservation: confirmed ? this.#settledReservation(reservation, usage) : requested.budgetReservation,
    }
    try { await localWrite(() => writeRecallSelection(root, receipt), this.#recovered) }
    catch {
      // Reservation stays in place even if the final receipt cannot be made durable.
      const unknown = { ...requested, state:'unknown', callState:'unknown', reasonCode:'receipt-unsaved',
        reason:'已发送补查，但本地回执未能确认保存。请先核对，不会自动重发' }
      this.#review.observe(unknown)
      return unknown
    }
    this.#review.observe(receipt)
    if (parsed.repaired && state === 'completed') this.#recovered('json-repaired')
    if (state === 'partial' && selectionRefs.length) this.#recovered('partial-saved', selectionRefs.length)
    this.#recordUsage({ at: completedAt ?? this.#clock(), promptTokens: built.promptTokens, usage, outcome: state })
    return receipt
  }

  /** Keep ordinary sources provisional until the turn's privacy intent is known. */
  pauseSession(sessionId) {
    this.#buffers.delete(sessionId)
  }

  observe(session, event) {
    if (this.#disposed || session === undefined || event === undefined) return
    const sessionId = typeof session.id === 'string' ? session.id : undefined
    if (sessionId === undefined) return
    if (!this.#canWrite(sessionId)) { this.pauseSession(sessionId); return }
    if (event.type === 'agent/inbox/spliced') {
      if (!this.#config.capture.enabled) return
      const messages = (event.data?.inserted ?? []).filter(isNativeUserInput)
        .map(message => ({ message, text: textOfContent(message.content) }))
      if (messages.some(({ text }) => looksSensitive(text) || analyzeUserMessageControls(text).noSaveDirective)) return
      const eventTime = sourceEventTime(event.time)
      if (eventTime !== undefined && messages.length) {
        const times = this.#queuedUserTimes.get(session) ?? new Map()
        for (const { message } of messages) {
          if (!times.has(message.id)) times.set(message.id, { eventTime, timeZone: message.source.clientTimeZone })
        }
        while (times.size > 64) times.delete(times.keys().next().value)
        this.#queuedUserTimes.set(session, times)
      }
      for (const { message, text } of messages) {
        if (isBareRemember(text)) this.#startRemembering(session, event, message)
        else if (explicitRememberText(text) !== null) this.#persistMessage(this.#messageInput(session, { ...event, data: message }, 'user', text))
      }
      return
    }
    if (event.type === 'user/message') {
      const text = textOfContent(event.data?.content)
      const times = this.#queuedUserTimes.get(session), messageId = event.data?.id
      const submission = times?.get(messageId)
      times?.delete(messageId)
      if (this.#config.capture.enabled && !this.#buffers.get(sessionId)?.privacy &&
          isNativeUserInput(event.data) && isBareRemember(text)) {
        this.#startRemembering(session, event, event.data)
      }
      if (text !== '') this.#push(session, event, 'user', text, submission)
      return
    }
    if (event.type === 'assistant/message') {
      const text = textOfContent(event.data?.message?.content)
      if (text !== '') this.#push(session, event, 'assistant', text)
      return
    }
    if (event.type === 'turn/end') {
      const buffered = this.#buffers.get(sessionId)
      this.#buffers.delete(sessionId)
      if (buffered === undefined || buffered.sources.length === 0) return
      try {
        this.#acceptTurn(session, buffered, event.data?.reason?.kind === 'completed')
      } catch (error) {
        this.#logger?.warn?.(`[dsh-memory] turn intake not persisted: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** Complete the local save before the chat model responds to the command. */
  waitForRemembering(session, messages) {
    const jobs = this.#remembering.get(session)
    if (!jobs) return undefined
    const pending = messages.map(message => jobs.get(message.id)).filter(Boolean)
    return pending.length ? Promise.all(pending) : undefined
  }

  #startRemembering(session, event, message) {
    let jobs = this.#remembering.get(session)
    if (!jobs) {
      jobs = new Map()
      this.#remembering.set(session, jobs)
    }
    if (jobs.has(message.id)) return
    jobs.set(message.id, this.#rememberPrevious(session, event, message).catch(error => {
      this.#logger?.warn?.(`[dsh-memory] previous message could not be remembered: ${error.message}`)
    }))
    if (jobs.size > 64) jobs.delete(jobs.keys().next().value)
  }

  async #rememberPrevious(session, event, command) {
    const root = this.#store?.root
    const cwd = session.header?.cwd
    if (typeof root !== 'string' || typeof cwd !== 'string') return
    const projectKey = projectIdentity(cwd).key
    const query = this.#ctx?.get?.('sessionQuery')
    let previous
    const haveNativeHistory = typeof query?.observeSession === 'function' && Number.isSafeInteger(event.seq)
    if (haveNativeHistory) {
      const observation = await query.observeSession(session.id, { projectionMode: 'none', signal: this.#abort.signal })
      try {
        if (typeof observation.header?.cwd === 'string' && projectIdentity(observation.header.cwd).key !== projectKey) return
        previous = previousUserInput(observation, event, command)
      } finally {
        observation[Symbol.dispose]()
      }
    } else {
      const data = session.deriveMessages?.().findLast(message => isNativeUserInput(message) &&
        message.id !== command.id && !isBareRemember(textOfContent(message.content)))
      if (data) previous = { data }
    }
    if (!previous || this.#disposed || !this.#config.capture.enabled || !this.#canWrite(session.id) || this.#buffers.get(session.id)?.privacy) return
    const text = textOfContent(previous.data.content)
    if (!text || looksSensitive(text) || memoryOptOut({ role: 'user', sourceKind: 'user', text })) return
    const id = sourceIdOf({ sessionId: session.id, role: 'user', messageId: previous.data.id, text })
    if (!canReadSource(root, id)) return
    const existing = readSource(root, id)
    if (!existing && !this.#allowsHistory(session.id, previous.time)) return
    if (existing && (existing.sessionId !== session.id || existing.projectKey !== projectKey || existing.text !== text)) return
    if (readTurnIntakes(root).intakes.some(intake => intake.sessionId === session.id &&
        intake.reason === NO_SAVE_REASON && intake.sourceIds?.includes(id))) return
    if (!existing && (!haveNativeHistory || !this.#persistMessage(this.#messageInput(session, previous, 'user', text)))) return
    const source = existing ?? readSource(root, id)
    grantSourceRecall(root, source, projectKey, { remembered: true })
  }

  /** Abort the in-flight request; journaled sources and tasks survive. */
  dispose() {
    this.#disposed = true
    clearTimeout(this.#repairTimer)
    this.#sourceFootprint?.dispose()
    this.#abort.abort()
    this.#activeClaim?.()
    this.#activeClaim = null
    this.#buffers.clear()
  }

  /** Await the extraction chain and drain any pending journaled tasks. */
  async flush() {
    await this.#queue
    await this.#processPendingIntakes()
    await this.#drain()
  }

  /** Resume pending turn intakes and tasks after a plugin restart. */
  async resume() {
    if (this.#resuming !== null) return this.#resuming
    this.#resuming = (async () => {
      const settledAt = this.#recoverLocalResults()
      await this.#processPendingIntakes()
      await this.#drain(undefined, settledAt)
    })()
    try {
      await this.#resuming
    } finally {
      this.#resuming = null
    }
  }

  // Only recover a mechanically fixable response or a known local write
  // failure from a previous boot. Never promote a guess to a paid request.
  #recoverLocalResults() {
    const root = this.#store?.root
    if (this.#disposed || !root || !this.#config.capture.enabled || !this.#config.capture.automatic) return
    const version = captureLedgerVersion(root)
    const journal = readCaptureTaskJournal(root)
    if (journal.corrupt) return
    if (journal.rows.every(row => row.status === 'done' || row.status === 'skipped')) return version
    for (const row of journal.rows) {
      const retryWrite = row.localWriteFailed && this.#startupWrites.get(row.id) === row.revision
      if (row.status !== 'failed' || row.callState !== 'completed' || row.resultFinishKind !== 'stop' ||
          row.localRepair || row.repairCheckedAt || row.revokedOnRestore || row.resultTruncated || !(row.resultParseFailed || retryWrite) ||
          typeof row.resultText !== 'string' || row.continuationTaskIds?.length ||
          !row.segment?.entries?.length || !this.#allowsTask(row)) continue
      let parsed
      try { parsed = parseExtraction(row.resultText, row.requestMaxItems) } catch { continue }
      if (parsed.complete !== true || !parsed.items.length) continue
      updateCaptureTask(root, row.id, {status:'pending', localRepair:true, replay:true, resultParseFailed:false,
        reason:retryWrite ? '已保留完整回执，等待核对原文并恢复本地写入' : '已在本地修复回执格式，等待核对原文'},
      {expectedRevision:row.revision ?? 1})
    }
  }

  receiptStatus() { return this.#review.summary() }
  inspectReceipts(eligible, unchanged) { return this.#review.inspect(this.#store, eligible, unchanged) }

  /** Panel/status view: task counts without exposing source text. */
  status({ includeTasks = true } = {}) {
    const root = this.#store?.root
    if (typeof root !== 'string') return { counts: countCaptureTasks([]), tasks: [] }
    const footprint = this.#sourceFootprint?.read()
    const footprintKey = [footprint?.state, footprint?.sources?.count, footprint?.sources?.bytes].join(':')
    const version = captureLedgerVersion(root)
    let snapshot = this.#panelSnapshot
    if (version === null || snapshot?.version !== version || snapshot.footprintKey !== footprintKey) {
      const { tasks, summary, cacheable } = this.#buildPanelStatus(root, footprint)
      snapshot = { version, footprintKey, summary, tasks }
      this.#panelSnapshot = cacheable && version !== null && captureLedgerVersion(root) === version ? snapshot : null
    }
    const result = structuredClone(snapshot.summary)
    if (includeTasks) result.tasks = structuredClone(snapshot.tasks)
    this.#refreshUsageDay()
    return { ...result, budget: { used: this.#callsToday,
      ...(this.#config.capture.automatic === false ? { automaticPaused: true } : {}) } }
  }

  #buildPanelStatus(root, footprint) {
    const { tasks: allTasks, intakes, corruptTasks, storage, readable } = readCapturePanelJournals(root, footprint?.sources)
    const limit = 200
    const byId = new Map(allTasks.map(task => [task.id, task]))
    const capacityFor = requestOutputCapacity(allTasks)
    const partialPlans = new Map()
    const repairs = new Map()
    if (!corruptTasks && !intakes.corrupt) for (const task of allTasks) {
      const plan = repairPlan(task, this.#config.capture)
      if (plan && this.#allowsTask(task)) repairs.set(task.id, plan)
    }
    const parents = new Set()
    for (const id of repairs.keys()) {
      let child = byId.get(id)
      while (child?.parentTaskId && !parents.has(child.parentTaskId)) {
        const parent = byId.get(child.parentTaskId)
        if (!parent?.continuationTaskIds?.includes(child.id)) break
        parents.add(parent.id)
        child = parent
      }
    }
    const awaitingChild = task => parents.has(task.id)
    let stoppedPartial = 0
    for (const task of allTasks) {
      if (task.status !== 'partial') continue
      const plan = this.#recoveryPlan(task, byId, capacityFor)
      partialPlans.set(task.id, plan)
      if (plan.kind === 'blocked' && !repairs.has(task.id) && !awaitingChild(task)) stoppedPartial++
    }
    const planFor = task => partialPlans.get(task.id) ?? this.#recoveryPlan(task, byId, capacityFor)
    let visibleTasks = allTasks
    if (allTasks.length > limit) {
      const selected = new Set()
      const reserved = new Set()
      // Keep the oldest eligible task in each recovery state accessible even
      // when newer stopped or running tasks fill the detail window.
      for (const task of allTasks) {
        if (!RECOVERABLE_TASK_STATES.has(task.status) || task.continuationTaskIds?.length) continue
        const state = captureResultUnconfirmed(task) ? 'unknown' : task.status
        if (reserved.has(state) || planFor(task).kind === 'blocked') continue
        selected.add(task)
        reserved.add(state)
        if (reserved.size === RECOVERABLE_TASK_STATES.size) break
      }
      for (let index = allTasks.length - 1; index >= 0 && selected.size < limit; index--) {
        const task = allTasks[index]
        if (task.status !== 'done' && task.status !== 'skipped') selected.add(task)
      }
      for (let index = allTasks.length - 1; selected.size < limit; index--) selected.add(allTasks[index])
      visibleTasks = allTasks.filter(task => selected.has(task))
    }
    const tasks = visibleTasks.map((task) => {
      const plan = planFor(task)
      const diagnostics = failureDiagnostics({ code: task.resultFailureCode, status: task.resultHttpStatus,
        requestId: task.resultRequestId })
      let reason = typeof task.reason === 'string' ? task.reason : null
      if (plan.waitReason === 'output-capacity') reason = plan.reason
      else if (task.status === 'pending' && reason === OUTPUT_CAPACITY_WAIT && plan.kind === 'retry') {
        reason = '已收到可用回执，等待继续提炼'
      } else if (task.status === 'unknown' && reason?.startsWith('模型提取结果未知：')) reason = UNKNOWN_EXTRACTION_REASON
      return {
        id: task.id,
        revision: task.revision ?? null,
        status: task.status,
        callState: task.callState,
        segmentIndex: task.segment?.index ?? null,
        total: task.segment?.total ?? null,
        attempts: task.attempts ?? 0,
        ...(repairs.has(task.id) ? {repairAt:repairs.get(task.id).at,repairLocal:repairs.get(task.id).local} : {}),
        ...(awaitingChild(task) ? {repairChild:true} : {}),
        parentTaskId: task.parentTaskId ?? null,
        continuationTaskIds: task.continuationTaskIds ?? [],
        recoveryOf: task.recoveryOf ?? null,
        recovery: {
          eligible: plan.kind !== 'blocked',
          ...(plan.kind === 'replay' && task.callState === 'completed' ? { localOnly:true } : {}),
          requiresConfirmation: plan.kind === 'confirm',
          reason: plan.reason ?? null,
        },
        reason,
        resultFinishKind: diagnosticToken(task.resultFinishKind) ?? null,
        resultFailureCode: diagnostics.resultFailureCode ?? null,
        resultHttpStatus: diagnostics.resultHttpStatus ?? null,
        resultRequestId: diagnostics.resultRequestId ?? null,
        waitReason: plan.waitReason ?? task.waitReason ?? null,
        resumeAt: task.status === 'pending' ? task.resumeAt ?? null : null,
        updatedAt: task.updatedAt ?? null,
      }
    })
    // Source readability may change without any ledger edit. Recheck those
    // recovery plans instead of caching their authority checks.
    return {
      tasks,
      cacheable: readable && !allTasks.some(task => typeof task.replayUnavailableSourceId === 'string'),
      summary: {
        timings: captureTimings(allTasks),
        counts: countCaptureTasks(allTasks), stoppedPartial,
        routeUnavailable: allTasks.filter(task => task.status === 'pending' && task.reason === '模型路由暂不可用').length,
        reviewCount: allTasks.filter(task => task.status === 'failed' || task.status === 'unknown' ||
          task.status === 'partial' && !task.continuationTaskIds?.length && partialPlans.get(task.id)?.kind !== 'blocked').length,
        health: { corruptTasks }, degraded: !readable || corruptTasks > 0 || intakes.corrupt > 0,
        storageState: footprint?.state ?? 'unavailable', storage,
        intakes: {
          total: intakes.intakes.length,
          pending: intakes.intakes.filter(intake => intake.status === 'pending').length,
          corrupt: intakes.corrupt,
        },
      },
    }
  }

  /** Transparent source compression + ledger compaction; never deletes user原文. */
  maintain(options = {}) {
    const root = this.#store?.root
    if (typeof root !== 'string') return { pruned: null, storage: null }
    // User message originals are evidence, not garbage: compress them losslessly
    // and keep their ids. Only ledgers are compacted (latest revision per id).
    const compressed = compressCaptureSources(root)
    const compacted = compactCaptureLedgers(root)
    return { pruned: null, compressed: { ...compressed, compacted }, storage: captureStorageStatus(root) }
  }

  async maintainInBackground(isIdle = () => true) {
    const root = this.#store?.root
    if (typeof root !== 'string') return
    const shouldContinue = () => !this.#disposed && this.#config.maintenance.enabled && isIdle()
    await compressCaptureSourcesInBatches(root, shouldContinue)
    if (shouldContinue()) compactCaptureLedgers(root)
  }

  /** Explicit retry for an unknown/failed task; never called automatically. */
  retry(taskId, options = {}) {
    if (this.#disposed) return { ok: false, reason: '插件正在重新加载，请稍后再试' }
    const root = this.#store?.root
    if (typeof root !== 'string') return { ok: false, reason: 'storage unavailable' }
    const ledger = readCaptureTaskJournal(root)
    if (ledger.corrupt) return {ok:false,reason:'任务日志有损坏，请先核对备份，未安排恢复'}
    const allTasks = ledger.rows
    const byId = new Map(allTasks.map(task => [task.id, task]))
    const task = byId.get(taskId)
    if (task === undefined) return { ok: false, reason: 'task not found' }
    if (options.expectedRevision !== undefined && task.revision !== options.expectedRevision) {
      return { ok: false, reason: '任务状态已变化，请重新查看' }
    }
    const capacityFor = requestOutputCapacity(allTasks)
    let plan = this.#recoveryPlan(task, byId, capacityFor)
    if (plan.kind === 'blocked') return { ok: false, reason: plan.reason }
    if (options.localOnly) {
      if (plan.kind !== 'replay' || task.callState !== 'completed' || options.singleRequest) {
        return {ok:false,reason:'没有可本地恢复的完成回执，未发起模型请求'}
      }
      const pending = updateCaptureTask(root,task.id,{
        status:'pending', localRepair:true, manual:true, replay:true, replayUnavailableSourceId:undefined,
        waitReason:null, resumeAt:null, retryAt:this.#clock(), reason:'等待核对原文，仅在本地恢复',
      },{expectedRevision:task.revision ?? 1})
      if (!pending) return {ok:false,reason:'任务状态已变化，请重新查看'}
      this.#scheduleDrain(task.id)
      return {ok:true,id:task.id,replay:true,localOnly:true}
    }
    const singleRequest = options.singleRequest === true
    if (singleRequest) {
      const outputTokenLimit = options.maxOutputTokens
      const hasPartialResult = ['split', 'completion'].includes(plan.kind) &&
        task.status === 'partial' && task.callState === 'completed' && task.result?.applied > 0 &&
        (task.result?.complete === false || task.result?.truncated === true) &&
        typeof task.resultText === 'string' && task.resultText.trim() !== ''
      if ((outputTokenLimit !== null && (!Number.isSafeInteger(outputTokenLimit) || outputTokenLimit < 1)) ||
          (plan.kind === 'capacity'
            ? outputTokenLimit !== null && Number.isSafeInteger(task.requestMaxTokens) && outputTokenLimit <= task.requestMaxTokens
            : !hasPartialResult)) {
        return { ok: false, reason: '这次恢复无法在已授权的单次输出额度内执行' }
      }
      if (capacityFor({ ...task, manual: true, recoveryOf: task.id, outputTokenLimit }).blocked) {
        return { ok: false, reason: '已授权的额度与同模型无正文的请求相同或更低，未安排恢复' }
      }
      plan = { kind: plan.kind === 'capacity' ? 'capacity' : 'single-completion', outputTokenLimit }
    }
    if (plan.kind === 'confirm' && options.confirmUnknown !== true) {
      return { ok: false, reason: 'unknown result needs confirmUnknown=true before retrying' }
    }
    const result = this.#applyRecovery(root, task, plan, singleRequest)
    if (!result.ok) return result
    this.#scheduleDrain(singleRequest ? result.continuationTaskIds[0] : undefined)
    return result
  }

  /** Decide from the current ledger without writing a task or scheduling a call. */
  #recoveryPlan(task, byId, capacityFor, seen = new Set()) {
    if (task.revokedOnRestore === true) return { kind: 'blocked', reason: '来源受禁存凭据保护，不能重新提炼' }
    const source = task.replayUnavailableSourceId
    if (typeof source === 'string' && (!canReadSource(this.#store.root, source) || readSource(this.#store.root, source) === null)) {
      return { kind: 'blocked', reason: '已保存结果的来源原文不可读' }
    }
    if (task.status === 'running') return { kind: 'blocked', reason: 'task is still running' }
    if (task.status === 'done') return { kind: 'blocked', reason: 'task already finished' }
    if (!RECOVERABLE_TASK_STATES.has(task.status) || seen.has(task.id)) {
      return { kind: 'blocked', reason: '任务已跳过或没有可恢复的来源' }
    }
    seen.add(task.id)
    if (captureResultUnconfirmed(task)) return { kind: 'confirm' }

    const partial = task.status === 'partial' || task.partial === true
    if (partial && Array.isArray(task.continuationTaskIds) && task.continuationTaskIds.length > 0) {
      const children = []
      for (const id of task.continuationTaskIds) {
        const child = byId.get(id)
        if (!child) continue
        const plan = this.#recoveryPlan(child, byId, capacityFor, seen)
        if (plan.kind !== 'blocked' && plan.kind !== 'confirm') children.push({ task: child, plan })
      }
      return children.length > 0 ? { kind: 'children', children }
        : { kind: 'blocked', reason: '没有可自动继续的补全子段，请查看子任务状态' }
    }
    if (partial && emptyCapacityResult(task)) {
      return task.recoveryOf ? { kind: 'blocked', reason: '显式恢复后仍无可用正文，请检查宿主模型配置' }
        : { kind: 'capacity', outputTokenLimit: null }
    }
    const savedResult = typeof task.resultText === 'string' && task.resultText.trim() !== ''
    // Older builds marked a paid, truncated response as failed if its JSON was
    // cut off. Replaying can split that range without resending the parent.
    // A processed partial already has its result and follows the bounded rules.
    if (savedResult && task.resultTruncated === true && task.callState === 'completed' && (!partial || !task.result)) {
      return { kind: 'replay' }
    }
    if (!partial) {
      if (savedResult && task.resultParseFailed !== true) return { kind: 'replay' }
      if (task.status === 'pending' && task.callState === 'not-sent' && task.route && capacityFor(task).blocked) {
        return { kind: 'blocked', waitReason: 'output-capacity', reason: OUTPUT_CAPACITY_WAIT }
      }
      return { kind: 'retry' }
    }
    const entries = task.segment?.entries ?? []
    const halves = continuationRanges(task, entries, this.#store.root)
    if (halves) return { kind: 'split', halves }
    if (task.completionOf !== undefined && task.result?.applied === 0) {
      return { kind: 'blocked', reason: '上轮补全没有新增记忆，剩余范围无法拆分' }
    }
    const depth = completionDepth(task, byId)
    if (entries.length > 0 && depth < MAX_COMPLETION_ROUNDS) return { kind: 'completion', depth }
    return { kind: 'blocked', reason: '已达有界补全上限或没有可用范围' }
  }

  #applyRecovery(root, task, plan, singleRequest = false) {
    const taskId = task.id
    if (plan.kind === 'children') {
      let retried = 0
      for (const child of plan.children) {
        retried += this.#applyRecovery(root, child.task, child.plan).retried ?? 1
      }
      return { ok: true, id: taskId, continuation: true, retried }
    }
    const previousBudget = automaticBudget(task)
    let parentRevision = task.revision ?? 1
    if ((task.automaticCallDay === undefined || task.automaticCallAt === undefined) && previousBudget.calls > 0) {
      const updated = updateCaptureTask(root, taskId, { automaticCallDay: previousBudget.day, automaticCalls: previousBudget.calls,
        automaticCallAt: task.automaticCallAt ?? task.lastCallAt }, { expectedRevision: parentRevision })
      if (updated === null) return { ok: false, reason: '任务状态已变化，请重新查看' }
      parentRevision = updated.revision
    }
    if (plan.kind === 'capacity' || plan.kind === 'single-completion') {
      // Keep the old paid receipt immutable; a deterministic child represents
      // one explicitly authorized attempt on this range.
      const completion = plan.kind === 'single-completion'
      const turnKey = `${task.id}:${completion ? 'single-completion' : 'capacity-recovery'}`
      const sourceIds = task.sourceIds ?? []
      const id = captureTaskIdOf({ sessionId: task.sessionId, turnKey, segmentIndex: 0, sourceIds, total: 1 })
      const recovery = writeCaptureTask(root, {
        id, sessionId: task.sessionId, projectKey: task.projectKey,
        turnKey, parentTaskId: task.id, recoveryOf: task.id,
        segment: task.segment, sourceIds, route: task.route,
        appliedContents: this.#appliedContents(task), outputTokenLimit: plan.outputTokenLimit,
        status: 'pending', callState: 'not-sent', attempts: 0, manual: true,
        ...(singleRequest ? { singleRequest: true } : {}),
        ...(completion ? { completion: true, completionOf: task.completionOf ?? task.id } : {}),
        reason: completion ? '显式单次补全，保留旧调用回执' : '显式恢复已确认无正文的缺失范围，保留旧调用回执',
        createdAt: this.#clock(),
      }, { ifAbsent: true })
      if (singleRequest && (recovery.singleRequest !== true || recovery.outputTokenLimit !== plan.outputTokenLimit || recovery.attempts > 0)) {
        return { ok: false, reason: '该段已有其他恢复任务，请重新查看' }
      }
      const linked = updateCaptureTask(root, taskId, { continuationTaskIds: [id], retryAt: this.#clock() },
        singleRequest ? { expectedRevision: parentRevision } : undefined)
      if (linked === null) return { ok: false, reason: '任务状态已变化，请重新查看' }
      return { ok: true, id: taskId, continuationTaskIds: [id], recovery: true }
    }
    if (plan.kind === 'split' || plan.kind === 'completion') {
      const retryTask = { ...task, manual: true, appliedContents: this.#appliedContents(task) }
      const entries = task.segment?.entries ?? []
      const continuationTaskIds = plan.kind === 'split' ? this.#scheduleContinuations(retryTask, entries, plan.halves)
        : this.#scheduleCompletion(retryTask, entries, retryTask.appliedContents, plan.depth)
      updateCaptureTask(root, taskId, { continuationTaskIds, manual: true, retryAt: this.#clock() })
      return { ok: true, id: taskId, [plan.kind === 'split' ? 'continuation' : 'completion']: true, continuationTaskIds }
    }
    const replay = plan.kind === 'replay'
    const updated = updateCaptureTask(root, taskId, {
      status: 'pending',
      callState: replay ? 'completed' : 'not-sent',
      reason: replay ? 'local replay of the saved result' : 'manual retry requested',
      retryAt: this.#clock(),
      manual: true,
      waitReason: null,
      resumeAt: null,
      completion: task.completion === true || (replay && (task.status === 'partial' || task.partial === true)),
      ...(!replay
        ? { resultText: undefined, resultTruncated: undefined, resultUsage: undefined, resultParseFailed: undefined, localRepair:undefined,
            resultFinishKind: undefined, resultFailureCode: undefined, resultHttpStatus: undefined, resultRequestId: undefined,
            routeMissing:modelUnavailable(task) || task.routeMissing, localWriteFailed:undefined, replay: false }
        : { replay: true, replayUnavailableSourceId: undefined }),
    }, {expectedRevision:parentRevision})
    if (!updated) return {ok:false,reason:'任务状态已变化，请重新查看'}
    return { ok: true, id: taskId, ...(replay ? { replay: true } : {}) }
  }

  /** Use current memory records as proof of what this range already saved. */
  #appliedContents(task, ledger) {
    const taskIds = new Set([task.id])
    const parentOf = row => row.parentTaskId ?? row.completionOf ?? row.recoveryOf
    if (parentOf(task)) {
      const byId = new Map((ledger ?? readCaptureTasks(this.#store.root)).map(row => [row.id, row]))
      let parent = byId.get(parentOf(task))
      while (parent && !taskIds.has(parent.id) && parent.projectKey === task.projectKey && parent.sessionId === task.sessionId) {
        taskIds.add(parent.id)
        parent = byId.get(parentOf(parent))
      }
    }
    this.#store.refreshScope('global', null)
    let records = this.#store.captureView('global', null).linked
    if (isValidProjectKey(task.projectKey)) {
      this.#store.refreshScope('project', task.projectKey)
      records = records.concat(this.#store.captureView('project', task.projectKey).linked)
    }
    const saved = new Set()
    for (const record of records) {
      if (!taskIds.has(record.captureTaskId) || !['active', 'candidate'].includes(record.status) ||
          looksSensitive(record.content) ||
          record.sourceRefs?.some(ref => !canReadSource(this.#store.root, ref.sourceId))) continue
      saved.add(record.content)
    }
    return [...saved]
  }

  /** Bounded "missing only" pass for a dense segment that cannot be split further. */
  #scheduleCompletion(task, entries, appliedContents, plannedDepth) {
    const root = this.#store?.root
    if (typeof root !== 'string') return []
    const tasks = new Map(readCaptureTasks(root).map(entry => [entry.id, entry]))
    const depth = plannedDepth ?? completionDepth(task, tasks)
    if (depth >= MAX_COMPLETION_ROUNDS) return []
    const ranges = entries.map((entry) => ({ sourceId: entry.sourceId, from: entry.from, to: entry.to }))
    if (ranges.length === 0) return []
    const sourceIds = [...new Set(ranges.map((entry) => entry.sourceId))]
    const id = captureTaskIdOf({
      sessionId: task.sessionId,
      turnKey: `${task.id}:completion${depth + 1}`,
      segmentIndex: 0,
      sourceIds,
      total: 1,
    })
    if (!tasks.has(id)) {
      writeCaptureTask(root, {
        id,
        sessionId: task.sessionId,
        projectKey: task.projectKey,
        turnKey: `${task.id}:completion${depth + 1}`,
        parentTaskId: task.id,
        completionOf: task.completionOf ?? task.id,
        completionDepth: depth + 1,
        completionBudgetVersion: 1,
        completion: true,
        outputTokenLimit: task.outputTokenLimit,
        appliedContents,
        segment: { index: 0, total: 1, entries: ranges, aligned: task.segment?.aligned === true },
        sourceIds,
        status: 'pending',
        callState: 'not-sent',
        attempts: 0,
        explicit: task.explicit === true,
        manual: task.manual === true,
        route: task.route ?? null,
        reason: '有界遗漏补全',
        createdAt: this.#clock(),
      })
    }
    return [id]
  }

  #messageInput(session, event, role, text, submission) {
    const message = role === 'user' ? event.data : event.data?.message
    const messageId = typeof message?.id === 'string' ? message.id : null
    const sourceKind = typeof message?.source?.kind === 'string' ? message.source.kind : 'unknown'
    const sourceForm = typeof message?.source?.form === 'string' ? message.source.form : undefined
    const projectKey = typeof session.header?.cwd === 'string' ? projectIdentity(session.header.cwd).key : null
    const input = {
      sessionId: session.id,
      messageId,
      projectKey,
      sourceKind,
      sourceForm,
      eventSeq: event.seq,
      eventTime: submission?.eventTime ?? event.time,
      // Admission can occur long after submission, including after restart.
      timeZone: submission?.timeZone ?? (event.type === 'agent/inbox/spliced' ? message?.source?.clientTimeZone : undefined),
      role,
      at: this.#clock(),
      text,
    }
    const id = sourceIdOf(input)
    if (role === 'user' && sourceKind === 'user' && event.type === 'user/message' && this.#store?.root && projectKey) {
      const previous = precedingUserSourceId(session, { ...input, sourceId: id })
      if (previous && hasSourceRecallGrant(this.#store.root, previous, projectKey)) {
        return { ...input, id, previousUserSourceId: previous }
      }
    }
    return { ...input, id }
  }

  #persistMessage(input) {
    const root = this.#store?.root
    if (typeof root !== 'string' || !canReadSource(root, input.id) || looksSensitive(input.text)) return
    let source
    try {
      source = saveSource(root, input)
    } catch (error) {
      this.#logger?.warn?.(`[dsh-memory] source not persisted: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    return this.#acceptSource(root, input, source)
  }

  #acceptSource(root, input, source) {
    const { role, sourceKind, text, projectKey } = input
    if (source.projectKey !== projectKey) return
    if (role === 'user' && sourceKind === 'user' && explicitRememberText(text) !== null) {
      try { grantSourceRecall(root, { ...source, text, projectKey }, projectKey) }
      catch (error) { this.#logger?.warn?.(`[dsh-memory] explicit memory could not be enabled: ${error.message}`) }
    }
    return source
  }

  #persistTurnSources(root, sources, projectKey) {
    const allowed = sources.filter(source => source.projectKey === projectKey && !looksSensitive(source.text))
    const results = saveTurnSources(root, allowed)
    return allowed.filter((input, i) => {
      const { source, error } = results[i]
      if (source) return this.#acceptSource(root, input, source)
      if (error) this.#logger?.warn?.(`[dsh-memory] source not persisted: ${error instanceof Error ? error.message : String(error)}`)
      return false
    })
  }

  #push(session, event, role, text, submission) {
    if (!this.#config.capture.enabled) return
    const source = this.#messageInput(session, event, role, text, submission)
    let buffer = this.#buffers.get(session.id)
    if (buffer === undefined) {
      buffer = { sources: [], privacy: null }
      this.#buffers.set(session.id, buffer)
    }
    buffer.sources.push(source)
    const reason = isDirectUserSource(source) && analyzeUserMessageControls(text).noSaveDirective ? NO_SAVE_REASON
      : looksSensitive(text) ? SENSITIVE_REASON : null
    const root = this.#store?.root
    if (reason && typeof root === 'string' && (!buffer.privacy || reason === NO_SAVE_REASON)) {
      buffer.privacy = reason
      // Explicit commands may already have been made available before the reply.
      discardTurnSources(root, buffer.sources.map(item => item.id))
    } else if (!buffer.privacy && role === 'user' && source.sourceKind === 'user' && explicitRememberText(text) !== null) {
      this.#persistMessage(source)
    }
  }

  #acceptTurn(session, buffer, completed) {
    if (this.#disposed) return
    const root = this.#store?.root
    if (typeof root !== 'string') return
    const cwd = typeof session.header?.cwd === 'string' ? session.header.cwd : undefined
    if (cwd === undefined) return
    const { sources, privacy } = buffer
    const identity = projectIdentity(cwd)
    const sourceRecords = privacy ? sources : this.#persistTurnSources(root, sources, identity.key)
    if (sourceRecords.length === 0) return
    if (privacy) discardTurnSources(root, sourceRecords.map(source => source.id))
    else if (!completed) return
    // Keep every authorized source for provenance, but count only dialogue
    // toward minTurnChars. DSH also emits tools, skills and injected memory as
    // user-role messages; these cannot qualify a short turn for a paid call.
    const chars = sourceRecords.reduce((sum, source) => sum + source.text.length, 0)
    const dialogueChars = sourceRecords.reduce((sum, source) =>
      isDirectUserSource(source) || source.role === 'assistant' ? sum + source.text.length : sum, 0)
    const explicit = sourceRecords.some((source) => source.role === 'user' && source.sourceKind === 'user' && EXPLICIT_MEMORY_PATTERN.test(source.text))
    const userSources = sourceRecords.filter(isDirectUserSource)
    const bareOnly = userSources.length > 0 && userSources.every(source => isBareRemember(source.text))
    const id = turnIdOf({ sessionId: session.id, sourceIds: sourceRecords.map((source) => source.id) })
    const existing = readTurnIntakes(root).intakes.find((intake) => intake.id === id && intake.status !== 'failed')
    if (existing !== undefined) return
    let skipped = privacy
    if (!skipped && !this.#config.capture.enabled) skipped = 'capture disabled'
    if (!skipped && bareOnly) skipped = '仅包含记住指令，原文按来源处理'
    if (!skipped && dialogueChars < this.#config.capture.minTurnChars && !explicit && !userSources.some(isOrdinaryDecision)) {
      skipped = 'turn shorter than capture.minTurnChars'
    }
    const intake = writeTurnIntake(root, {
      id,
      sessionId: session.id,
      projectKey: identity.key,
      cwd,
      sourceIds: sourceRecords.map((source) => source.id),
      chars,
      // Freeze the layout before scheduling. A restart or a settings change
      // must never shift the unprocessed tail over an existing paid range.
      segmentChars: this.#segmentChars(),
      explicit,
      route: this.#routeFromSession(session),
      status: skipped === null ? 'pending' : 'skipped',
      reason: skipped,
      createdAt: this.#clock(),
    })
    // Source retrieval is independent of extraction quota, but uses the same
    // completed-turn consent. Never retroactively authorize old journal files.
    if (this.#config.capture.enabled && !privacy) {
      for (const source of userSources) {
        try { if (source.sourceKind === 'user' && !memoryOptOut(source)) grantSourceRecall(root, source, identity.key) }
        catch (error) { this.#logger?.warn?.(`[dsh-memory] source indexing grant failed: ${error.message}`) }
      }
    }
    if (intake.status === 'pending') this.#enqueueIntake(intake)
  }

  /** Synchronous route hint from the session header; never invents a provider. */
  #routeFromSession(session) {
    const extraction = this.#config.extraction
    if (extraction.provider !== null && extraction.model !== null) {
      return { provider: extraction.provider, model: extraction.model }
    }
    try {
      const header = session.requestHeader?.()?.config
      if (header !== undefined && typeof header.provider === 'string' && typeof header.model === 'string') {
        return { provider: header.provider, model: header.model }
      }
    } catch {
      // Fall through to the default route at processing time.
    }
    return null
  }

  #enqueueIntake(intake) {
    this.#queue = this.#queue
      .then(() => this.#processIntake(intake))
      .catch((error) => {
        this.#logger?.warn?.(`[dsh-memory] capture scheduling failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  }

  async #processPendingIntakes() {
    const root = this.#store?.root
    if (typeof root !== 'string') return
    const { intakes, corrupt } = readTurnIntakes(root, {strict:true})
    if (corrupt) return
    for (const intake of intakes) {
      if (intake.status !== 'pending') continue
      await this.#processIntake(intake)
    }
  }

  #segmentChars() {
    return Math.max(4000, Math.min(16000, Math.round((this.#config.extraction.maxInputTokens ?? 12000) * 1.33)))
  }

  async #processIntake(intake) {
    if (this.#disposed) return
    if (!this.#config.capture.enabled) return
    const root = this.#store?.root
    if (typeof root !== 'string') return
    if (!this.#allowsTask(intake)) {
      updateTurnIntake(root, intake.id, {status:'skipped', reason:'当前会话已停止写入，跳过旧消息'})
      return
    }
    const sources = intake.sourceIds.map((id) => ({ sourceId: id }))
    const aligned = Number.isSafeInteger(intake.segmentChars) && intake.segmentChars >= 4000 && intake.segmentChars <= 16000
    const segments = segmentSources(root, sources, aligned ? intake.segmentChars : this.#segmentChars(), aligned)
    if (segments.length === 0) {
      updateTurnIntake(root, intake.id, { status: 'failed', reason: '来源原文无法回读' })
      return
    }
    for (let index = 0; index < segments.length; index += 1) {
      const entries = segments[index]
      const id = captureTaskIdOf({
        sessionId: intake.sessionId,
        turnKey: intake.id,
        segmentIndex: index,
        sourceIds: entries.map((entry) => entry.sourceId),
        total: segments.length,
      })
      writeCaptureTask(root, {
        id,
        sessionId: intake.sessionId,
        projectKey: intake.projectKey,
        turnKey: intake.id,
        segment: {
          index,
          aligned,
          total: segments.length,
          entries: entries.map((entry) => ({ sourceId: entry.sourceId, from: entry.from, to: entry.to })),
        },
        sourceIds: [...new Set(entries.map((entry) => entry.sourceId))],
        status: 'pending',
        callState: 'not-sent',
        attempts: 0,
        explicit: intake.explicit === true,
        route: intake.route ?? null,
        reason: intake.route === null ? '模型路由暂不可用' : null,
        createdAt: this.#clock(),
      }, { ifAbsent: true })
    }
    updateTurnIntake(root, intake.id, { status: 'done', reason: null })
    await this.#drain()
  }

  async #drain(onlyTaskId, settledAt) {
    if (this.#disposed) return
    if (this.#draining !== null) {
      await this.#draining
      if (onlyTaskId !== undefined) return this.#drain(onlyTaskId)
      return
    }
    const root = this.#store?.root
    if (typeof root !== 'string') return
    this.#draining = (async () => {
      // Reuse only a negative result from this same resume. The intake may
      // have added work, or another process may have replaced the journal.
      if (settledAt && settledAt === captureLedgerVersion(root)) {
        clearTimeout(this.#repairTimer)
        return
      }
      // A damaged final revision could conceal the reservation of a paid
      // request. In that case an older pending revision is not authorization.
      let ledger = readCaptureTaskJournal(root)
      if (ledger.corrupt) return
      // Nothing can settle or need a repair in an entirely terminal snapshot.
      // Keep no cached verdict: the next intake always reads its own journal.
      if (ledger.rows.every(row => row.status === 'done' || row.status === 'skipped')) {
        if (onlyTaskId === undefined) clearTimeout(this.#repairTimer)
        return
      }
      this.#settleAll(root)
      const processed = new Set()
      const waitingForOutput = new Set()
      for (;;) {
        if (this.#disposed) return
        if (processed.size) ledger = readCaptureTaskJournal(root)
        if (ledger.corrupt) return
        const pending = ledger.rows.filter(entry => entry.status === 'pending' && !processed.has(entry.id) &&
          (onlyTaskId === undefined ? !this.#singleRequests.has(entry.id) : entry.id === onlyTaskId))
          .sort((a,b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        // A requested capacity recovery can unblock the other pending jobs in
        // this drain, so run it before revisiting the route that stalled.
        const task = pending.find(entry => entry.manual === true && entry.recoveryOf) ?? pending[0]
        if (task === undefined) break
        processed.add(task.id)
        const release = claimCaptureTask(root, task.id)
        if (!release) continue
        this.#activeClaim = release
        try {
          const outcome = await this.#processTask(task, ledger.rows)
          if (outcome === 'waiting-for-output') waitingForOutput.add(task.id)
          if (outcome === 'received-output' && waitingForOutput.size > 0) {
            const latest = readCaptureTasks(root)
            const capacityFor = requestOutputCapacity(latest)
            for (const row of latest) {
              if (!waitingForOutput.has(row.id) || row.status !== 'pending' || row.callState !== 'not-sent' ||
                  capacityFor(row).blocked) continue
              waitingForOutput.delete(row.id)
              processed.delete(row.id)
            }
          }
        } catch {
          if (!this.#disposed) this.#recordInterruption(root, task)
        } finally {
          if (this.#activeClaim === release) {
            this.#activeClaim = null
            release()
          }
        }
      }
      const rows = this.#settleAll(root)
      if (onlyTaskId === undefined && rows && !this.#disposed) await this.#runRepair(root, rows)
    })()
    try {
      await this.#draining
    } finally {
      this.#draining = null
    }
  }

  #recordInterruption(root,task) {
    // A journal write or unexpected error must not escape into the turn.
    this.#logger?.warn?.('[dsh-memory] capture task failed, journal retained for review')
    try {
      const current = readCaptureTasks(root).find(row => row.id === task.id)
      if (current && ['running','pending'].includes(current.status)) {
        const unknown = captureResultUnconfirmed(current)
        updateCaptureTask(root, task.id, unknown ? { status:'unknown', callState:'unknown', reason:UNKNOWN_EXTRACTION_REASON }
          : { status:'failed', reason:'本地处理未完成，已保留原有记录，请核对后再恢复' },
        {expectedRevision:current.revision ?? 1})
      }
    } catch {
      // The journal itself may be unavailable; keep the turn alive.
    }
  }

  // One due leaf per pass, after ordinary work. Saving the check time before
  // resolving the model also backs off unavailable catalogs across restarts.
  async #runRepair(root, rows) {
    clearTimeout(this.#repairTimer)
    const jobs = tasks => {
      const candidates = []
      for (const task of tasks) {
        const plan = repairPlan(task, this.#config.capture)
        if (plan && this.#allowsTask(task)) candidates.push({task, ...plan})
      }
      return candidates.sort((a,b) => a.at-b.at)
    }
    const queue = jobs(rows)
    const now = this.#clock()
    let job = queue[0]
    for (const {task,local,at} of queue) {
      if (Math.max(at,this.#nextRepair) > now) break
      const release = claimCaptureTask(root,task.id)
      if (!release) continue
      this.#activeClaim = release
      try {
        const ledger = readCaptureTaskJournal(root)
        if (ledger.corrupt || readTurnIntakes(root,{strict:true}).corrupt) return
        const checked = updateCaptureTask(root,task.id,{
          repairTries:(task.repairTries ?? 0)+1, repairCheckedAt:now,
        },{expectedRevision:task.revision ?? 1})
        if (checked) {
          const outcome = await this.#processTask(checked,ledger.rows,local?'local':'model')
          if (outcome === 'received-output') this.#scheduleDrain()
        }
      } catch {
        if (!this.#disposed) this.#recordInterruption(root,task)
      } finally {
        if (this.#activeClaim === release) { this.#activeClaim=null; release() }
      }
      if (this.#disposed) return
      this.#nextRepair = this.#clock()+2000
      job = jobs(this.#settleAll(root) ?? [])[0]
      break
    }
    if (job && !this.#disposed) {
      const wait = Math.max(2000, Math.min(3_600_000, Math.max(job.at,this.#nextRepair)-this.#clock()))
      this.#repairTimer = setTimeout(() => this.resume().catch(() => {
        this.#logger?.warn?.('[dsh-memory] repair deferred until next journal check')
      }),wait)
      this.#repairTimer.unref?.()
    }
  }

  #scheduleDrain(onlyTaskId) {
    if (onlyTaskId !== undefined) this.#singleRequests.add(onlyTaskId)
    this.#queue = this.#queue.then(() => this.#drain(onlyTaskId)).catch(() => {}).finally(() => {
      if (onlyTaskId !== undefined) this.#singleRequests.delete(onlyTaskId)
    })
  }

  #allowsTask(task) {
    return this.#canWrite(task.sessionId) && this.#allowsHistory(task.sessionId, task.createdAt)
  }

  async #processTask(task, rows, repair) {
    const root = this.#store?.root
    if (typeof root !== 'string') return
    if (!this.#config.capture.enabled) return
    const updatePending = patch => updateCaptureTask(root, task.id, patch, { expectedRevision: task.revision ?? 1 })
    if (repair !== 'model' && ['unknown', 'requested'].includes(task.callState)) {
      updatePending({ status: 'unknown', callState: 'unknown',
        reason: '已有请求但没有可核验的完成回执，不自动重发' })
      return
    }
    const { intakes, corrupt } = readTurnIntakes(root, { strict:true })
    if (corrupt) {
      updatePending({ status:'failed', reason:'原文授权记录损坏，暂停提炼和回执重放' })
      return
    }
    const authority = captureAuthority(task, rows, intakes)
    if (!authority) {
      updatePending({ status:'skipped', reason:'提炼任务与原文授权不一致，未发送请求或重放回执' })
      return
    }
    if (!this.#allowsTask(authority)) {
      updatePending({ status:'skipped', reason:'当前会话已停止写入，未重发或应用历史请求' })
      return
    }
    if (repair !== 'model' && (task.callState === 'completed' || task.localRepair) && typeof task.resultText !== 'string') {
      updatePending({ status:'unknown', callState:'unknown', reason:'缺少本地完成回执，未重发请求' })
      return
    }
    const taskSourceIds = new Set(task.sourceIds ?? task.segment.entries.map(ref => ref.sourceId))
    const denied = intakes.some(entry => (entry.noSave || [NO_SAVE_REASON, SENSITIVE_REASON].includes(entry.reason)) &&
      (entry === authority || entry.sourceIds?.some(id => taskSourceIds.has(id))))
    if (denied || [...new Set([...(authority.sourceIds ?? []), ...taskSourceIds])].some(id => {
      const source = readSource(root, id)
      return source && (looksSensitive(source.text) ||
        isDirectUserSource(source) && analyzeUserMessageControls(source.text).noSaveDirective)
    })) {
      updatePending({ status: 'skipped',
        reason: '来源含疑似凭据或已明确禁存，未请求提炼或应用旧回执' })
      return
    }
    if (repair !== 'model' && typeof task.resultText === 'string') {
      const claim = updatePending({status:'running',callState:'completed',...(repair ? {localRepair:true} : {})})
      if (claim) await this.#replayStoredResult(claim, authority)
      return
    }
    if (this.#config.capture.automatic === false && !task.explicit && !task.manual) {
      const patch = { waitReason: 'automatic-paused', resumeAt: null, reason: '自动模型调用已暂停，可显式恢复' }
      if (Object.entries(patch).some(([key, value]) => task[key] !== value)) updatePending(patch)
      return
    }
    let route = task.route
    const repairAllowed = () => !this.#disposed && this.#config.capture.enabled &&
      (!repair || (this.#config.capture.automatic && this.#config.capture.autoRetry))
    if (repair === 'model' || task.routeMissing) {
      let current
      try { current = this.#ctx.get('agentDefaultModel')?.currentSelection?.() } catch {}
      route = await repairRoute(task,
        this.#config.extraction,current,this.#getLlm(),this.#abort.signal)
      if (!repairAllowed()) return
      if (!route) {
        updatePending({routeMissing:true, ...(repair ? {} : {status:'failed'}),
          reason:'提炼模型不可用，请检查同一服务商的模型名称和地址'})
        return
      }
    }
    if (route === null || route === undefined) {
      route = await this.#defaultRoute()
      if (this.#disposed) return
      if (route === undefined) {
        updatePending({ status: 'pending', reason: '模型路由暂不可用' })
        return
      }
      task = updatePending({ route })
      if (task === null) return
    }
    if (route.reasoningEffort === undefined) {
      const effort = await this.#effortFor(route.provider, route.model, this.#config.extraction.reasoningEffort)
      if (this.#disposed) return
      if (effort.reasoningEffort !== undefined) {
        route = { ...route, ...effort }
        task = updatePending({ route })
        if (task === null) return
      }
    }
    if (!repairAllowed()) return
    const explicit = task.explicit === true
    const entries = []
    for (const ref of task.segment.entries) {
      const source = readSource(root, ref.sourceId)
      if (source === null) {
        updatePending({ status: 'failed', callState: 'not-sent', sourceMissing:true, reason: '来源原文无法回读，未发送模型请求' })
        return
      }
      if (!matchesSourceRange(task,source,ref)) {
        updatePending({ status:'skipped', callState:'not-sent', reason:'提炼任务与原文范围不一致，未发送请求' })
        return
      }
      entries.push({ ...ref, source })
    }
    const modelEntries = entries.filter(isModelEvidenceSource)
    const forgottenSources = this.#deletedSourceIds()
    if (entries.some((entry) => forgottenSources.has(entry.source.id) || !canReadSource(root, entry.source.id))) {
      updatePending({
        status: 'skipped',
        callState: 'not-sent',
        reason: '来源已随用户遗忘进入 tombstone，后台任务不再提炼',
      })
      return
    }
    // Internal context (runtime/skill/memory/tool/bridge/time) is useful
    // context but is not user-authored evidence. Do not spend a model request
    // on a segment that contains no direct user message.
    const hasUserEvidence = modelEntries.some((entry) => isDirectUserSource(entry.source))
    if (!hasUserEvidence) {
      updatePending({
        status: 'skipped',
        callState: 'not-sent',
        reason: entries.some(entry => memoryOptOut(entry.source))
          ? '明确不保存或仅供验收的虚构资料，来源保留但不提炼；未请求模型'
          : '该段仅含内部上下文或桥接/助手内容，没有用户直接证据；未请求模型',
      })
      return
    }
    const ledger = readCaptureTasks(root)
    if (task.singleRequest === true && !ledger.some(parent => parent.id === task.recoveryOf &&
        parent.status === 'partial' && parent.continuationTaskIds?.includes(task.id))) return
    const { maxTokens, blocked } = repair === 'model'
      ? { maxTokens: undefined, blocked:false }
      : requestOutputCapacity(ledger)(task, route)
    if (blocked) {
      const patch = { status: 'pending', callState: 'not-sent', reason: OUTPUT_CAPACITY_WAIT, waitReason: null, resumeAt: null }
      if (Object.entries(patch).some(([key, value]) => (task[key] ?? null) !== value)) updatePending(patch)
      return 'waiting-for-output'
    }
    const modelText = ({source, from, to}) => source.text.slice(
      isDirectUserSource(source) ? Math.max(from, sessionBodyOffset(source.text)) : from, to)
    const transcript = modelEntries.map((entry) => {
      const text = modelText(entry)
      const stamp = typeof entry.source.at === 'number' && Number.isFinite(entry.source.at)
        ? new Date(entry.source.at).toISOString()
        : '时间未知'
      return `[${entry.source.id}] ${sourceLabel(entry.source)}（来源时间 ${stamp}）：${text}`
    }).join('\n\n')
    // A later range still needs the bounded beginning of the same user message:
    // otherwise a tail of neutral filler loses the original "remember this"
    // intent. This context is explanatory only and never evidence.
    const contextBySource = new Map()
    for (const entry of modelEntries) {
      if (entry.from <= 0 || contextBySource.has(entry.source.id)) continue
      contextBySource.set(entry.source.id, {
        sourceId: entry.source.id,
        role: entry.source.role,
        sourceKind: entry.source.sourceKind,
        text: modelText({ source:entry.source, from:0, to:600 }),
      })
    }
    const context = [...contextBySource.values()]
    const lastUser = [...modelEntries].reverse().find((entry) => isDirectUserSource(entry.source))
    const lastUserText = lastUser === undefined ? '' : modelText(lastUser)
    const identity = { key: task.projectKey }
    const sourceIds = new Set(modelEntries.map((entry) => entry.source.id))
    const sameSource = []
    for (const projectKey of [null, identity.key]) {
      const scope = projectKey === null ? 'global' : 'project'
      for (const record of this.#store.captureView(scope, projectKey).linked) {
        if (sameSource.length >= 6) break
        if (record.scope !== scope || scope !== 'global' && record.projectKey !== identity.key) continue
        if (record.sourceRefs?.some(ref => sourceIds.has(ref.sourceId))) sameSource.push(record)
      }
    }
    const searched = this.#index.search(lastUserText, {
      statuses: ['active', 'candidate'],
      projectKey: identity.key,
      scopes: ['project', 'global'],
      now: this.#clock(),
      limit: 10,
    }).map((hit) => hit.record)
    const seenExisting = new Set()
    const existing = []
    for (const record of [...sameSource, ...searched]) {
      if (seenExisting.has(record.id) || looksSensitive(record.content) ||
          record.sourceRefs?.some(ref => !canReadSource(root, ref.sourceId))) continue
      seenExisting.add(record.id)
      existing.push(record)
    }
    // Size the item limit within this request's token budget, with room for
    // JSON and evidence quotes.
    // A null limit lets the host choose its output length, and records that
    // all verified rows from that response can be replayed on restart.
    const maxItems = null
    let prompt
    try {
      prompt = buildExtractionPrompt({
        transcript,
        existing,
        context,
        explicit: task.explicit === true,
        applied: repair || task.parentTaskId || task.completionOf || task.recoveryOf ? this.#appliedContents(task, ledger) : [],
        maxItems,
        now: this.#clock(),
      })
    } catch (error) {
      updatePending({ status: 'failed', callState: 'not-sent', reason: `提示词构建失败: ${error instanceof Error ? error.message : String(error)}` })
      return
    }
    const promptTokens = estimateTokens(prompt)
    if (!this.#allowsTask(authority)) {
      updatePending({status:'skipped', reason:'本次提炼的写入授权已撤回，未发送请求'})
      return
    }
    if (!repairAllowed()) return
    const automaticReservation = repair === 'model' || (!explicit && task.manual !== true)
      ? this.#trackAutomaticCall(promptTokens, maxTokens)
      : null
    const budget = automaticBudget(task)
    const callDay = automaticReservation?.day ?? dayKey(this.#clock())
    try {
      const claim = updatePending({
        status: 'running',
        callState: 'requested',
        route, routeMissing:undefined, sourceMissing:undefined, failedAt:undefined,
        ...(repair ? {
          // Keep a bounded copy of the last partial receipt through a failed
          // follow-up, without allocating a new task for each retry.
          ...(task.status === 'partial' ? {priorPartial:{
            text:task.resultText, result:task.result, finish:task.resultFinishKind, usage:task.resultUsage,
            requestId:task.resultRequestId, completedAt:task.completedAt,
          }} : {}),
          repairLeaf:true, resultText:undefined, result:undefined, resultTruncated:undefined, resultUsage:undefined,
          resultFinishKind:undefined, resultFailureCode:undefined, resultHttpStatus:undefined, resultRequestId:undefined,
          resultReceivedAt:undefined, resultParseFailed:undefined, replay:false, completedAt:undefined,
        } : {}),
        attempts: (task.attempts ?? 0) + 1,
        lastCallAt: this.#clock(),
        startedAt: this.#clock(),
        requestMaxTokens: maxTokens ?? null,
        requestMaxItems: maxItems,
        promptTokens,
        reason: null,
        waitReason: null,
        resumeAt: null,
        ...(automaticReservation === null ? {} : {
          automaticCallDay: callDay,
          automaticCallAt: automaticReservation.at,
          automaticCalls: (budget.day === callDay ? budget.calls : 0) + 1,
          budgetReservation: { ...automaticReservation, state: 'reserved' },
        }),
      })
      if (claim === null) {
        this.#releaseCall(automaticReservation)
        return
      }
      task = claim
    } catch (error) {
      this.#releaseCall(automaticReservation)
      throw error
    }
    let result
    try {
      result = await this.#collect(route, prompt, { maxTokens })
    } catch (error) {
      if (this.#disposed) return
      // Only a provider outcome, not a host-side stream failure, settles the call.
      if (error?.completed === true) {
        const receipt = { resultFinishKind: error.finishKind, resultUsage: error.usage ?? null,
          ...error.failureDiagnostics,
          reasoningChars: error.reasoningChars ?? 0, promptTokens, transcriptChars: transcript.length, completedAt: this.#clock(),
          ...(automaticReservation === null ? {} : {
            budgetReservation: this.#settledReservation(automaticReservation, normalizeUsage(error.usage)),
          }) }
        // An empty reply cannot establish which range was covered. Keep the
        // receipt until a manual retry or an authorized background repair.
        if (error.finishKind === 'max-tokens' || error.finishKind === 'length') {
          updateCaptureTask(root, task.id, {
            ...receipt,
            status: 'partial',
            callState: 'completed',
            reason: '模型达到该次输出上限且未返回正文，已保留回执，可显式恢复缺失段',
          })
        } else updateCaptureTask(root, task.id, {
          ...receipt,
          status: 'failed',
          callState: 'completed',
          reason: `模型已结束但输出不可用：${error instanceof Error ? error.message : String(error)}；不会自动重试`,
        })
        this.#onExtraction({ at: this.#clock(), taskId: task.id, promptTokens, estimatedPromptTokens: promptTokens,
          transcriptChars: transcript.length, chunks: 1, calls: 1, truncated: ['max-tokens', 'length'].includes(error.finishKind) ? 1 : 0,
          items: 0, applied: 0, rejected: 0, usage: receipt.resultUsage, status: ['max-tokens', 'length'].includes(error.finishKind) ? 'partial' : 'failed' })
        return
      }
      // Retain the uncertainty even when a later retry has been authorized.
      updateCaptureTask(root, task.id, {
        status: 'unknown',
        callState: 'unknown',
        failedAt: this.#clock(), resultFinishKind: error?.finishKind,
        ...error?.failureDiagnostics,
        reason: UNKNOWN_EXTRACTION_REASON,
      })
      this.#logger?.warn?.('[dsh-memory] extraction result unknown; retained in journal')
      this.#onExtraction({
        at: this.#clock(),
        taskId: task.id,
        promptTokens,
        estimatedPromptTokens: promptTokens,
        transcriptChars: transcript.length,
        chunks: 1,
        calls: 1,
        truncated: 0,
        items: 0,
        applied: 0,
        rejected: 0,
        usage: null,
        status: 'unknown',
      })
      return
    }
    // A revoked session keeps its billing state only, never a new copy of text.
    if (!this.#allowsTask(authority)) {
      await localWrite(() => updatePending({ status:'skipped', callState:'completed',
        reason:'写入授权已撤回，只保留请求状态，不写入新记忆',
        resultFinishKind:result.finishKind, resultUsage:result.usage ?? null,
        ...(automaticReservation === null ? {} : {
          budgetReservation:this.#settledReservation(automaticReservation, normalizeUsage(result.usage)) }),
      }), this.#recovered)
      return
    }
    // Persist the paid result before any parse/apply step. If the process dies
    // here, recovery replays this text locally instead of calling the model.
    const stored = await localWrite(() => updatePending({
      callState: 'completed',
      reason: null,
      resultReceivedAt: this.#clock(),
      resultText: result.text,
      resultTruncated: result.truncated === true,
      resultUsage: result.usage ?? null,
      resultFinishKind: result.finishKind,
      reasoningChars: result.reasoningChars,
      promptTokens,
      transcriptChars: transcript.length,
      ...(automaticReservation === null ? {} : {
        budgetReservation: this.#settledReservation(automaticReservation, normalizeUsage(result.usage)),
      }),
    }), this.#recovered)
    if (!stored || this.#disposed) return
    await this.#applyStoredResult(stored, result.text, {
      authority,
      truncated: result.truncated === true,
      usage: result.usage ?? null,
    }, entries, { promptTokens, transcriptChars: transcript.length, calls: 1 })
    return 'received-output'
  }

  async #replayStoredResult(task, authority) {
    const root = this.#store?.root
    if (typeof root !== 'string') return
    const entries = []
    for (const ref of task.segment?.entries ?? []) {
      const source = readSource(root, ref.sourceId)
      if (source === null) {
        updateCaptureTask(root, task.id, { status: 'failed', callState: 'completed', replayUnavailableSourceId: ref.sourceId,
          reason: '已保存结果的来源原文不可读，保留原回执' })
        return
      }
      if (!matchesSourceRange(task,source,ref)) {
        updateCaptureTask(root,task.id,{status:'skipped',callState:'completed',reason:'回执与原文范围不一致，未写入记忆'})
        return
      }
      entries.push({ ...ref, source })
    }
    if (entries.some(entry => memoryOptOut(entry.source)) &&
        !entries.some(entry => isDirectUserSource(entry.source) && !memoryOptOut(entry.source))) {
      updateCaptureTask(root, task.id, { status: 'skipped', callState: 'completed',
        reason: '来源不允许保存记忆，保留已付费回执但不应用；未重发模型请求' })
      return
    }
    await this.#applyStoredResult(task, task.resultText, {
      authority,
      truncated: task.resultTruncated === true,
      usage: task.resultUsage ?? null,
    }, entries, {
      promptTokens: task.promptTokens ?? 0,
      transcriptChars: task.transcriptChars ?? 0,
      calls: 0,
      replayed: true,
    })
  }

  async #applyStoredResult(task, resultText, meta, entries, info) {
    const root = this.#store?.root
    if (typeof root !== 'string') return
    if (!this.#allowsTask(meta.authority)) {
      updateCaptureTask(root, task.id, { status:'skipped', callState:'completed', resultText:undefined,
        reason:'写入授权已撤回，只保留请求状态，不写入新记忆' })
      return
    }
    if (entries.some(entry => !canReadSource(root, entry.source.id))) {
      updateCaptureTask(root, task.id, { status: 'skipped', callState: 'completed',
        reason: '原文已撤销检索授权，保留已付费结果但不再写入记忆',
        result: { items: 0, applied: 0, rejected: 0, truncated: false } })
      return
    }
    const report = (partial, items, applied, rejected, status = partial ? 'partial' : 'done') => this.#onExtraction({
      at: this.#clock(),
      taskId: task.id,
      promptTokens: info.promptTokens,
      estimatedPromptTokens: info.promptTokens,
      transcriptChars: info.transcriptChars,
      chunks: 1,
      calls: info.calls ?? 0,
      truncated: partial ? 1 : 0,
      items,
      applied,
      rejected,
      usage: meta.usage ?? null,
      replayed: info.replayed === true,
      status,
    })
    let parsed, parsedAt
    try {
      parsed = parseExtraction(resultText, task.requestMaxItems)
      parsedAt = this.#clock()
    } catch (error) {
      if (meta.truncated === true) {
        // A known truncated response may contain prose/reasoning but no complete
        // JSON (or no JSON at all). Preserve that paid result and split the
        // covered range instead of failing the whole extraction.
        let continuationTaskIds = []
        const appliedContents = this.#appliedContents(task)
        if (task.singleRequest !== true && !task.localRepair && !task.repairLeaf) {
          continuationTaskIds = this.#scheduleContinuations({ ...task, appliedContents }, entries)
          if (continuationTaskIds.length === 0) continuationTaskIds = this.#scheduleCompletion(task, entries, appliedContents)
        }
        updateCaptureTask(root, task.id, {
          status: 'partial',
          callState: 'completed',
          reason: continuationTaskIds.length > 0
            ? `输出已截断且没有可解析条目，已应用 0 条并创建 ${continuationTaskIds.length} 个有界补全/子段任务`
            : task.singleRequest === true ? '单次恢复的输出仍被截断，已保留回执和未完成范围'
              : '输出已截断且没有可解析条目，已到有界补全上限；保留真实 partial 状态',
          result: { items: 0, applied: 0, rejected: 0, truncated: true },
          appliedContents,
          continuationTaskIds,
          promptTokens: info.promptTokens,
          transcriptChars: info.transcriptChars,
          completedAt: this.#clock(),
        })
        report(true, 0, 0, 0)
        return
      }
      updateCaptureTask(root, task.id, {
        status: 'failed',
        callState: 'completed',
        resultParseFailed: true,
        reason: '模型已返回但结果无法解析，已保留原始回执，不会自动重试',
      })
      report(false, 0, 0, 0, 'failed')
      return
    }
    const scopeInfo = {
      grants: [],
      scopes: [{ scope: 'global', projectKey: null }, { scope: 'project', projectKey: task.projectKey }],
      identity: { key: task.projectKey },
      session: { id: task.sessionId },
      entries,
      task,
    }
    let applied = 0
    let rejected = 0
    try {
      const appliedResult = await localWrite(() => {
        if (this.#disposed) throw new Error('disposed')
        if (!this.#allowsTask(meta.authority)) throw Object.assign(new Error('write revoked'), {code:'source-revoked'})
        return this.#applyCoordinator.apply(parsed.items, scopeInfo)
      }, this.#recovered, 'local-write')
      applied = appliedResult.applied
      rejected = appliedResult.rejected
    } catch (error) {
      if (this.#disposed) return
      updateCaptureTask(root, task.id, {
        status: error?.code === 'source-revoked' ? 'skipped' : 'failed',
        callState: 'completed',
        localWriteFailed:RECOVERABLE_IO.has(error?.code),
        reason: error?.code === 'source-revoked' ? '写入前原文已遗忘，保留已付费回执，不再写入'
          : error?.code === 'ENOSPC' ? '磁盘空间不足，已保留回执。释放空间后可本地恢复'
          : error?.code === 'EACCES' ? '写入权限不足，已保留回执。修正权限后可本地恢复'
          : '本地写入未完成，未替换的旧记录保持有效，已保留回执供本地恢复',
      })
      if (error?.code !== 'source-revoked') report(false, parsed.items.length, applied, rejected, 'failed')
      return
    }
    if (this.#disposed) return
    // Older response formats may omit the marker of complete coverage.
    const unresolved = meta.truncated === true || parsed.complete === false ||
      (parsed.complete === undefined && parsed.items.length >= MAX_MEMORIES_PER_PASS)
    const appliedContents = this.#appliedContents(task)
    const mayContinue = unresolved && task.singleRequest !== true && !task.localRepair && !task.repairLeaf
    let continuationTaskIds = mayContinue ? this.#scheduleContinuations({ ...task, appliedContents }, entries) : []
    if (mayContinue && continuationTaskIds.length === 0) {
      const noProgress = applied === 0 && task.completionOf !== undefined
      if (!noProgress) continuationTaskIds = this.#scheduleCompletion(task, entries, appliedContents)
    }
    const partial = unresolved
    updateCaptureTask(root, task.id, {
      status: partial ? 'partial' : 'done',
      callState: 'completed',
      reason: partial
        ? continuationTaskIds.length > 0
          ? `模型截断或未确认已完整覆盖，已应用 ${applied} 条并创建 ${continuationTaskIds.length} 个有界补全/子段任务`
          : task.singleRequest === true ? '单次恢复返回了正文，已保存可用结果并保留未完成范围'
          : applied === 0 && task.completionOf !== undefined
            ? '补全轮无进展，停止自动补全并保留真实 partial 状态'
            : '输出未完整且已到有界补全上限/无法拆分；保留真实 partial 状态'
        : null,
      result: { items: parsed.items.length, applied, rejected, truncated: partial, complete: parsed.complete ?? null },
      localWriteFailed:undefined,
      sourceGrants: [...(task.sourceGrants ?? []), ...scopeInfo.grants],
      ...(info.calls === 1 ? { parsedAt } : {}),
      appliedContents,
      continuationTaskIds,
      promptTokens: info.promptTokens,
      transcriptChars: info.transcriptChars,
      completedAt: this.#clock(),
    })
    report(partial, parsed.items.length, applied, rejected)
    if (parsed.repaired && !partial && rejected === 0) this.#recovered('json-repaired')
    if (info.replayed && !partial && !rejected) this.#recovered('local-replay')
    if (partial && applied) this.#recovered('partial-saved', applied)
    if (applied > 0) {
      this.#logger?.info?.(`[dsh-memory] captured ${applied} memory item(s) for ${task.projectKey}`)
      this.#onWrite()
    }
  }

  /** Mark partial parents done only when every direct child is done. */
  #settleAll(root) {
    for (let pass = 0; pass < 32; pass += 1) {
      const tasks = readCaptureTasks(root)
      const byId = new Map(tasks.map((task) => [task.id, task]))
      let changed = false
      for (const parent of tasks) {
        if (parent.status !== 'partial') continue
        const children = Array.isArray(parent.continuationTaskIds) ? parent.continuationTaskIds : []
        if (children.length === 0) continue
        if (!children.every((id) => ['done', 'skipped'].includes(byId.get(id)?.status))) continue
        updateCaptureTask(root, parent.id, {
          status: 'done',
          callState: 'completed',
          reason: '所有子段已覆盖完成',
          completedAt: this.#clock(),
        })
        changed = true
      }
      if (!changed) return tasks
    }
  }

  /** Create durable child tasks for the two halves of a capped/truncated range. */
  #scheduleContinuations(task, entries, plannedHalves) {
    if (Array.isArray(task.continuationTaskIds) && task.continuationTaskIds.length > 0) {
      return task.continuationTaskIds
    }
    const root = this.#store?.root
    if (typeof root !== 'string') return []
    const halves = plannedHalves ?? continuationRanges(task, entries, root)
    if (halves === null) return []
    const existing = new Set(readCaptureTasks(root).map((entry) => entry.id))
    const ids = []
    for (let index = 0; index < halves.length; index += 1) {
      const ranges = halves[index].map((entry) => ({ sourceId: entry.sourceId, from: entry.from, to: entry.to }))
      const sourceIds = [...new Set(ranges.map((entry) => entry.sourceId))]
      const id = captureTaskIdOf({
        sessionId: task.sessionId,
        turnKey: `${task.id}:c${index}`,
        segmentIndex: 0,
        sourceIds,
        total: halves.length,
      })
      ids.push(id)
      if (existing.has(id)) continue
      writeCaptureTask(root, {
        id,
        sessionId: task.sessionId,
        projectKey: task.projectKey,
        turnKey: `${task.id}:c${index}`,
        parentTaskId: task.id,
        depth: (task.depth ?? 0) + 1,
        appliedContents: Array.isArray(task.appliedContents) ? [...task.appliedContents] : [],
        outputTokenLimit: task.outputTokenLimit,
        segment: { index, total: halves.length, entries: ranges, aligned: task.segment?.aligned === true },
        sourceIds,
        status: 'pending',
        callState: 'not-sent',
        attempts: 0,
        explicit: task.explicit === true,
        manual: task.manual === true,
        route: task.route ?? null,
        reason: null,
        createdAt: this.#clock(),
      })
    }
    return ids
  }

  #deletedSourceIds() {
    const ids = new Set()
    for (const key of [null, ...this.#store.listProjects()]) {
      const scope = key === null ? 'global' : 'project'
      for (const record of this.#store.captureView(scope, key).deleted) {
        for (const ref of Array.isArray(record.sourceRefs) ? record.sourceRefs : []) {
          if (typeof ref.sourceId === 'string') ids.add(ref.sourceId)
        }
      }
    }
    return ids
  }

  #refreshUsageDay(at = this.#clock()) {
    const day = dayKey(at)
    if (day !== this.#day) {
      this.#day = day
      this.#callsToday = 0
    }
  }

  #trackAutomaticCall(promptTokens, outputTokens) {
    const at = this.#clock()
    this.#refreshUsageDay(at)
    this.#callsToday += 1
    return {
      day: this.#day,
      at,
      calendar: 'local',
      calls: 1,
      promptTokens,
      ...(outputTokens === undefined ? {} : { outputTokens, totalTokens: promptTokens + outputTokens }),
    }
  }

  #releaseCall(reservation) {
    if (reservation?.day === this.#day && this.#callsToday > 0) this.#callsToday -= reservation.calls ?? 1
  }

  #settledReservation(reservation, usage) {
    const actualTokens = usage?.totalTokens ?? (
      Number.isInteger(usage?.inputTokens) && Number.isInteger(usage?.outputTokens)
        ? usage.inputTokens + usage.outputTokens
        : null
    )
    return { ...reservation, state: 'settled', usage: usage ?? null, actualTokens }
  }

  #recordUsage({ at, promptTokens, usage, outcome }) {
    try {
      this.#onUsage({ at, promptTokens, usage: usage ?? null, outcome, calls: 1, items: 0, applied: 0 })
    } catch {
      // Usage reporting is advisory and must never affect the host turn.
    }
  }

  #getLlm() {
    try {
      return this.#ctx.get('llm')
    } catch {
      return undefined
    }
  }

  async #defaultRoute() {
    let selection
    try {
      selection = this.#ctx.get('agentDefaultModel')?.currentSelection?.()
    } catch {
      selection = undefined
    }
    if (selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model, ...(await this.#effortFor(selection.provider, selection.model, this.#config.extraction.reasoningEffort)) }
    }
    return undefined
  }

  async #resolveRoute(session) {
    const extraction = this.#config.extraction
    const explicit = extraction.provider !== null && extraction.model !== null
      ? { provider: extraction.provider, model: extraction.model }
      : undefined
    if (explicit !== undefined) {
      return { ...explicit, ...(await this.#effortFor(explicit.provider, explicit.model, extraction.reasoningEffort)) }
    }
    let header
    try {
      header = session.requestHeader?.()?.config
    } catch {
      header = undefined
    }
    if (header !== undefined && typeof header.provider === 'string' && typeof header.model === 'string') {
      return { provider: header.provider, model: header.model, ...(await this.#effortFor(header.provider, header.model, extraction.reasoningEffort)) }
    }
    let selection
    try {
      selection = this.#ctx.get('agentDefaultModel')?.currentSelection?.()
    } catch {
      selection = undefined
    }
    if (selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model, ...(await this.#effortFor(selection.provider, selection.model, extraction.reasoningEffort)) }
    }
    return undefined
  }

  async #resolveRecallRoute(session, modelSelection) {
    if (typeof modelSelection?.provider === 'string' && modelSelection.provider !== '' &&
        typeof modelSelection.model === 'string' && modelSelection.model !== '') {
      return {
        provider: modelSelection.provider,
        model: modelSelection.model,
        ...(typeof modelSelection.reasoningEffort === 'string' && modelSelection.reasoningEffort !== ''
          ? { reasoningEffort: modelSelection.reasoningEffort }
          : {}),
      }
    }
    return this.#resolveRoute(session)
  }

  async #effortFor(provider, model, configured) {
    if (typeof configured === 'string' && configured !== '') return { reasoningEffort: configured }
    const llm = this.#getLlm()
    try {
      const info = await modelInfoFor(llm, { provider, model }, this.#abort.signal)
      const offered = new Set((info?.reasoning?.efforts ?? []).map((effort) => effort.id))
      const picked = LOW_EFFORT_ORDER.find((id) => offered.has(id))
      return picked === undefined ? {} : { reasoningEffort: picked }
    } catch {
      return {}
    }
  }

  async #collect(route, prompt, { maxTokens, signal: requestSignal } = {}) {
    const llm = this.#getLlm()
    const controller = new AbortController()
    const signal = combineSignals(this.#abort.signal, requestSignal, controller.signal)
    if (signal?.aborted === true) {
      const error = new Error('request aborted before provider call')
      error.name = 'AbortError'
      error.notSent = true
      throw error
    }
    let text = ''
    let finish
    let streamError
    let usage = null
    let reasoningChars = 0
    try {
      const stream = llm.stream({
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        ...(maxTokens === undefined ? {} : { maxTokens }),
        signal,
      })
      for await (const chunk of watchStream(stream, signal, controller, this.#streamIdleMs)) {
        // DSH may emit a second finish for a failure in adapter cleanup. Keep
        // the model's first terminal result and continue reading accounting.
        if (!MODEL_FINISHES.has(finish?.kind)) {
          if (chunk.type === 'text-delta') text += chunk.text
          else if (chunk.type === 'reasoning-delta') reasoningChars += String(chunk.text ?? '').length
          else if (chunk.type === 'finish') finish = chunk.reason
        }
        if (chunk.type === 'usage') usage = normalizeUsage(chunk.usage ?? chunk) ?? usage
        else if (chunk.usage !== undefined) usage = normalizeUsage(chunk.usage) ?? usage
      }
    } catch (error) {
      if (!MODEL_FINISHES.has(finish?.kind)) streamError = error
    }
    if ((finish?.kind === 'length' || finish?.kind === 'max-tokens') && text.trim() !== '') {
      return { text, truncated: true, usage, finishKind: finish.kind, reasoningChars }
    }
    if (finish?.kind !== 'stop') {
      const finishKind = diagnosticToken(finish?.kind) ?? 'missing-finish'
      const error = new Error(`extraction stream ended with ${finishKind}`)
      error.finishKind = finishKind
      error.completed = MODEL_FINISHES.has(finish?.kind)
      error.failureDiagnostics = failureDiagnostics(finish?.failure ?? streamError?.failure ?? streamError)
      error.usage = usage
      error.reasoningChars = reasoningChars
      throw error
    }
    return { text, truncated: false, usage, finishKind: finish.kind, reasoningChars }
  }


}
