/** Durable receipts for the semantic-selection requests of a user turn. */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setImmediate as yieldToHost, setTimeout as delay } from 'node:timers/promises'
import { acquireFileLock, atomicWritePrivate, syncDirectory, withFileLock } from './persistence.js'

const ID_PATTERN = /^recall_[a-f0-9]{32}$/u
const FILE_PATTERN = /^recall\/selection\/(recall_[a-f0-9]{32})\.json$/u
const TEMP_PATTERN = /^(recall_[a-f0-9]{32})\.json\.(\d+)\.[a-f0-9-]{36}\.tmp$/u
const STATES = new Set(['requested', 'completed', 'failed', 'unknown', 'not-sent'])
const RECEIPT_CODES = new Set(['receipt-unknown', 'receipt-unreadable', 'receipt-unsaved', 'stream-idle', 'selection-timeout',
  'interrupted', 'cancelled', 'output-truncated', 'partial-evidence', 'invalid-output'])
// A file represents a single batch. Reconstruct summaries solely from the
// receipts for this turn; never let nested data supply another batch.
const TRANSIENT_FIELDS = ['slotKeys', 'resultText', 'selectionKeys', 'batches', 'omitted', 'deferredSlots']
const SAFE_REASONS = new Set([
  'recall receipt is unreadable',
  '模型选择输出未完整结束；不会自动重试',
  '上次选择请求已发送但没有可用回执；不会自动重试',
  '请求发送前，本轮已取消',
  '模型已结束但选择输出不可用；不会自动重试',
  '模型达到本次输出上限，未返回可核验的证据；不会自动重试',
  '已保留可核验的证据，其余部分未完成；不会自动重试',
  '模型选择回执未知；不会自动重试',
])
export const MAX_RECALL_SELECTION_BYTES = 256 * 1024

export const recallSelectionFileId = relative => FILE_PATTERN.exec(relative)?.[1]

function pathOf(root, id) {
  if (typeof root !== 'string' || root === '' || !ID_PATTERN.test(id)) throw new Error('invalid recall receipt path')
  return join(root, 'recall', 'selection', id + '.json')
}

export function recallSelectionId(sessionId, turnKey) {
  if (typeof sessionId !== 'string' || sessionId === '' || typeof turnKey !== 'string' || turnKey === '') return null
  return 'recall_' + createHash('sha256').update(sessionId + '\0' + turnKey).digest('hex').slice(0, 32)
}

export function recallSelectionBatchId(turnId, index) {
  if (index === 0) return turnId
  return 'recall_' + createHash('sha256').update(turnId + '\0batch\0' + index).digest('hex').slice(0, 32)
}

const unreadable = id => ({ id, callState: 'unknown', state: 'unknown', unreadable: true,
  reasonCode:'receipt-unreadable', reason: 'recall receipt is unreadable' })
const encode = task => Buffer.from(JSON.stringify(task) + '\n', 'utf8')

function removeReceiptText(task) {
  const unsafeReason = task.reason != null && !SAFE_REASONS.has(task.reason)
  const unsafeCode = task.reasonCode != null && !RECEIPT_CODES.has(task.reasonCode)
  if (!unsafeReason && !unsafeCode && !TRANSIENT_FIELDS.some(key => Object.hasOwn(task, key))) return task
  const ledger = { ...task }
  for (const key of TRANSIENT_FIELDS) delete ledger[key]
  if (unsafeCode) delete ledger.reasonCode
  if (unsafeReason) {
    ledger.reason = task.callState === 'unknown' ? '模型选择回执未知；不会自动重试'
      : task.state === 'failed' || task.callState === 'failed' ? '模型已结束但选择输出不可用；不会自动重试' : null
  }
  return ledger
}

function parseReceipt(bytes, id) {
  if (bytes?.length <= MAX_RECALL_SELECTION_BYTES) {
    try {
      const task = JSON.parse(bytes.toString('utf8'))
      if (task?.id === id && STATES.has(task.callState)) return task
    } catch { /* Preserve an unknown invocation when the receipt is unreadable. */ }
  }
  return null
}

/** Preserve the reservation and typed evidence references without a second copy of the text. */
export function sanitizeRecallSelectionBytes(bytes, id) {
  const raw = parseReceipt(bytes, id)
  if (!raw) return encode(unreadable(id))
  const clean = removeReceiptText(raw)
  return clean === raw ? bytes : encode(clean)
}

// Never traverse a redirected parent, including when no file yet exists.
function selectionDirectory(root, create = false) {
  const recall = join(root,'recall'), directory = join(recall,'selection')
  for (const path of [recall,directory]) {
    if (create) {
      try { mkdirSync(path,{mode:0o700}) }
      catch (error) { if (error?.code !== 'EEXIST') throw error }
    }
    if (!lstatSync(path).isDirectory()) throw new Error('invalid receipt directory')
  }
  return directory
}

/** A corrupt receipt fails closed: it must never authorize another paid call. */
export function readRecallSelection(root, id) {
  const file = pathOf(root, id)
  try {
    selectionDirectory(root)
    const info = lstatSync(file)
    const task = info.isFile() && info.size <= MAX_RECALL_SELECTION_BYTES ? parseReceipt(readFileSync(file), id) : null
    return task ? removeReceiptText(task) : unreadable(id)
  } catch (error) {
    return error?.code === 'ENOENT' ? null : unreadable(id)
  }
}

/** Read durable selection reservations; an unreadable file remains reserved today. */
export function* selectionReceipts(root, unknownDay = null, { strict = false } = {}) {
  let names
  try {
    names = readdirSync(selectionDirectory(root))
  } catch (error) {
    if (strict && error?.code !== 'ENOENT') throw error
    return
  }
  for (const name of names) {
    const id = recallSelectionFileId('recall/selection/' + name)
    if (!id) continue
    const task = readRecallSelection(root, id)
    if (!task) continue
    yield task.unreadable
      ? { ...task, budgetReservation: { day: unknownDay, calls: 1, state: 'reserved' } }
      : task
  }
}

export function readRecallSelections(...args) { return [...selectionReceipts(...args)] }

/** A call is claimed once under the same lock as migration and backup publication. */
export function writeRecallSelection(root, task, { createOnly = false } = {}) {
  const file = pathOf(root, task?.id)
  return withFileLock(join(root, '.write.lock'), () => {
    selectionDirectory(root,true)
    if (createOnly && (readRecallSelection(root, task.id) ||
        readdirSync(dirname(file)).some(name => TEMP_PATTERN.exec(name)?.[1] === task.id))) return false
    const bytes = encode(removeReceiptText(task))
    if (bytes.length > MAX_RECALL_SELECTION_BYTES) throw new Error('recall receipt exceeds the storage limit')
    atomicWritePrivate(file, bytes)
    return true
  })
}

/** Clean the live journal off the startup path. Each receipt is independently atomic. */
export async function scrubRecallSelectionReceipts(root, signal) {
  await yieldToHost()
  const recall = join(root, 'recall'), directory = join(recall, 'selection')
  let files
  try {
    if (!lstatSync(recall).isDirectory() || !lstatSync(directory).isDirectory()) throw new Error('invalid recall receipt directory')
    files = readdirSync(directory)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  for (const name of files) {
    if (signal?.aborted) return
    const temporary = TEMP_PATTERN.exec(name)
    const id = temporary?.[1] ?? recallSelectionFileId('recall/selection/' + name)
    if (!id) continue
    const file = join(directory, name)
    const lock = join(root, '.write.lock'), deadline = performance.now() + 3000
    let release
    while (!release) {
      if (signal?.aborted) return
      try { release = acquireFileLock(lock, 0) }
      catch (error) {
        if (error?.code !== 'memory-lock-in-use' || performance.now() >= deadline) throw error
        await delay(15)
      }
    }
    try {
      const info = lstatSync(file)
      if (info.isFile() && temporary) {
        let abandoned = false
        try { process.kill(Number(temporary[2]), 0) }
        catch (error) { abandoned = error?.code === 'ESRCH' }
        if (abandoned) {
          if (!readRecallSelection(root, id)) atomicWritePrivate(pathOf(root, id), encode(unreadable(id)))
          unlinkSync(file)
          syncDirectory(directory)
        }
      } else if (info.isFile()) {
        const bytes = info.size <= MAX_RECALL_SELECTION_BYTES ? readFileSync(file) : undefined
        const clean = sanitizeRecallSelectionBytes(bytes, id)
        if (clean !== bytes) atomicWritePrivate(file, clean)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    } finally { release() }
    await yieldToHost()
  }
}
