/**
 * Durable capture journal: full source messages, turn intakes, extraction tasks
 * and supersede intents.
 *
 * Every record is written with fsync (and atomic rename for whole files) so a
 * crash cannot lose the fact that a turn was accepted or that a paid request
 * completed. Full message text stays in one private source file (0600); tasks
 * and intakes contain only ids, offsets, status and small diagnostics.
 *
 * @module dsh-memory/host/capture-journal
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { readdir } from 'node:fs/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'

import { nextRevision } from './records.js'
import { atomicWritePrivate, syncDirectory, truncateFile } from './persistence.js'
import { readRevocationLedger, revocationKey } from './revocation-ledger.js'
import { readAuthorityIntent } from './authority-intent.js'
import { normalizeClientTimeZone, sourceEventSequence, sourceEventTime } from './source-time.js'
import { normalizeUsage } from './capture-budget.js'
import { SOURCE_PASSAGE_CACHE_DIR, SOURCE_PASSAGE_CACHE_KEY } from './paths.js'

export const CAPTURE_DIR = 'capture'
export const SOURCE_DIR = 'sources'
export const TASKS_FILE = 'capture-tasks.jsonl'
export const TURNS_FILE = 'capture-turns.jsonl'
export const NO_SAVE_REASON = '明确要求不保存当前问答，已跳过提炼'
export const REPLACEMENTS_FILE = 'capture-replacements.jsonl'
export const TASK_STATUSES = Object.freeze(['pending', 'running', 'done', 'partial', 'failed', 'unknown', 'skipped'])
export const CALL_STATES = Object.freeze(['not-sent', 'requested', 'completed', 'failed', 'unknown'])
const TASKS_COMPACT_BYTES = 512 * 1024
const SOURCE_ID_PATTERN = /^src_[a-f0-9]{24}$/u
const TASK_ID_PATTERN = /^cap_[a-f0-9]{24}$/u
const TURN_ID_PATTERN = /^turn_[a-f0-9]{24}$/u
const REPLACEMENT_ID_PATTERN = /^rep_[a-f0-9]{24}$/u

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function fsyncDir(dir) {
  try {
    const fd = openSync(dir, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // Directory fsync is best effort on platforms that do not support it.
  }
}

/** Write every byte, resuming at the returned byte offset on a legal short write. */
function writeAllSync(fd, content) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
  let offset = 0
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset)
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`short write made no progress at byte ${offset}/${buffer.length}`)
    }
    offset += written
  }
  return buffer.length
}

function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp`
  const fd = openSync(temp, 'w', 0o600)
  let complete = false
  try {
    writeAllSync(fd, content)
    fsyncSync(fd)
    complete = true
  } finally {
    closeSync(fd)
    if (!complete) {
      try { unlinkSync(temp) } catch { /* best effort; original file is untouched */ }
    }
  }
  renameSync(temp, file)
  fsyncDir(dirname(file))
}

function appendDurable(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const fd = openSync(file, 'a', 0o600)
  let start = 0
  try {
    start = fstatSync(fd).size
    writeAllSync(fd, `${JSON.stringify(value)}\n`)
    fsyncSync(fd)
  } catch (error) {
    // Never leave a partial journal line that could be mistaken for a task
    // identity; roll back to the pre-append byte offset.
    try { truncateFile(file, start) }
    catch (rollback) { error.rollbackFailed = rollback?.code ?? 'unknown' }
    throw error
  } finally {
    closeSync(fd)
  }
}

function captureDir(root) {
  return join(root, CAPTURE_DIR)
}

function sourceDir(root) {
  return join(captureDir(root), SOURCE_DIR)
}

/**
 * Stable source identity. A host message id or event sequence/time is used when
 * available; only a truly identity-less event falls back to role+content, which
 * may collapse two identical messages but never treats processing time as an
 * identity or double-bills a replay.
 */
export function sourceIdentityOf(input) {
  if (typeof input?.messageId === 'string' && input.messageId !== '') {
    return { kind: 'message-id', value: input.messageId }
  }
  if (Number.isInteger(input?.eventSeq)) return { kind: 'event-seq', value: String(input.eventSeq) }
  if (typeof input?.eventTime === 'number' && Number.isFinite(input.eventTime)) {
    return { kind: 'event-time', value: String(Math.floor(input.eventTime)) }
  }
  return { kind: 'content-fallback', value: `${input?.role === 'user' ? 'user' : 'assistant'}:${input?.text ?? ''}` }
}

/** Deterministic source id; processing time (`at`) is deliberately excluded. */
export function sourceIdOf(input) {
  const identity = sourceIdentityOf(input)
  return `src_${hash([
    input?.sessionId ?? '',
    input?.role === 'user' ? 'user' : 'assistant',
    identity.kind,
    identity.value,
    input?.text ?? '',
  ].join('\u0000')).slice(0, 24)}`
}

/** Recover only an exact old message-id identity. Never search other projects or guess a paraphrase. */
export function legacyMessageSourceId(record, ref, body) {
  if (ref?.sourceId !== undefined || ref?.role !== 'user' || ref.sourceKind !== 'user' ||
      !ref.sessionId || !ref.messageId || record?.quoted ||
      (record?.evidenceRole != null && record.evidenceRole !== 'user')) return null
  const text = body ?? record?.content
  if (typeof text !== 'string' || text.length < 4 || text.length > 240) return null
  const excerpt = ref.excerpt
  if (excerpt != null && excerpt !== text) return null
  return sourceIdOf({ ...ref, text })
}

export function recordSourceId(record, ref, body) {
  const id = ref?.sourceId
  return typeof id === 'string' && SOURCE_ID_PATTERN.test(id) ? id : legacyMessageSourceId(record, ref, body)
}

export function someRecordSource(record, matches) {
  return (record.sourceRefs ?? []).some(ref => {
    const id = recordSourceId(record, ref)
    return id !== null && matches(id, ref)
  })
}

/**
 * Persist one full source message and verify it can be read back.
 * @returns {{ id: string, sessionId: string, messageId: string | null, role: string, at: number, chars: number, identityKind: string }}
 */
export function saveSource(root, input) {
  const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
  const text = typeof input?.text === 'string' ? input.text : ''
  const role = input?.role === 'user' ? 'user' : 'assistant'
  const at = typeof input?.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now()
  if (sessionId === '' || text === '') throw new Error('source requires sessionId and text')
  const messageId = typeof input?.messageId === 'string' && input.messageId !== '' ? input.messageId : null
  const sourceKind = typeof input?.sourceKind === 'string' && input.sourceKind !== '' ? input.sourceKind : 'unknown'
  const sourceForm = typeof input?.sourceForm === 'string' && input.sourceForm !== '' ? input.sourceForm : undefined
  const eventTime = sourceEventTime(input.eventTime)
  const timeZone = eventTime !== undefined && role === 'user' && sourceKind === 'user'
    ? normalizeClientTimeZone(input.timeZone) : undefined
  const identity = sourceIdentityOf({ ...input, messageId, role, text })
  const id = sourceIdOf({ ...input, messageId, role, text })
  const previous = input.previousUserSourceId
  const file = join(sourceDir(root), `${id}.json`)
  const gzipFile = `${file}.gz`
  const payload = {
    id, sessionId, messageId, role, sourceKind,
    ...(sourceForm === undefined ? {} : { sourceForm }),
    eventTime, timeZone, eventSeq: sourceEventSequence(input.eventSeq),
    ...(role === 'user' && sourceKind === 'user' && typeof previous === 'string' &&
      previous !== id && SOURCE_ID_PATTERN.test(previous) ? { previousUserSourceId: previous } : {}),
    at, chars: text.length, identityKind: identity.kind,
    projectKey: typeof input.projectKey === 'string' ? input.projectKey : null,
    compressed: true, textHash: createHash('sha256').update(text).digest('hex'), textBytes: Buffer.byteLength(text),
  }
  if (!existsSync(file)) {
    // Compress the full original first, then publish metadata. A crash between
    // the two writes leaves an orphan .gz, never a metadata file that points
    // at missing text.
    writeAtomic(gzipFile, gzipSync(Buffer.from(text, 'utf8'), { level: 6 }))
    const payloadBack = gunzipSync(readFileSync(gzipFile)).toString('utf8')
    if (payloadBack !== text) {
      try { unlinkSync(gzipFile) } catch { /* best effort */ }
      throw new Error('source gzip write-back verification failed')
    }
    writeAtomic(file, `${JSON.stringify(payload)}\n`)
  }
  const back = readSource(root, id)
  if (back === null || back.text !== text) throw new Error('source read-back verification failed')
  return { id, sessionId, messageId, role, sourceKind, at, chars: text.length, identityKind: identity.kind, projectKey: back.projectKey ?? null }
}

/** Read one source, or null when missing/corrupt. */
export function readSource(root, id, { includeVerifiedHash = false } = {}) {
  if (typeof id !== 'string' || !SOURCE_ID_PATTERN.test(id)) return null
  try {
    const dir = sourceDir(root)
    const value = JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8'))
    if (value?.id !== id || typeof value.sessionId !== 'string') return null
    if (typeof value.text === 'string') return includeVerifiedHash ? { ...value, textHash: hash(value.text) } : value
    if (value.compressed !== true) return null
    const text = gunzipSync(readFileSync(join(dir, `${id}.json.gz`))).toString('utf8')
    const expectedHash = typeof value.textHash === 'string' ? value.textHash : undefined
    const verifiedHash = expectedHash !== undefined || includeVerifiedHash ? hash(text) : undefined
    if (expectedHash !== undefined && expectedHash !== verifiedHash) return null
    return { ...value, text, ...(includeVerifiedHash ? { textHash: verifiedHash } : {}) }
  } catch {
    return null
  }
}

// Each marker survives purge and compaction. A shared source cannot reintroduce
// forgotten words via a different active record that cites the same message.
function blockedFile(root, sourceId) { return join(sourceDir(root), sourceId + '.recall-blocked') }

function savedSourceBlock(file) {
  try {
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (!info) return null
    if (!info.isFile() || info.size > 16) return 'forgotten'
    const marker = readFileSync(file, 'utf8')
    return marker === 'forgotten\n' ? 'forgotten' : marker === 'revised\n' ? 'revised' : 'legacy'
  } catch (error) { return error?.code === 'ENOENT' ? null : 'forgotten' }
}

/** Older empty markers revoked the quote without recording why. */
export function sourceRecallBlock(root, id) {
  if (typeof id !== 'string' || !SOURCE_ID_PATTERN.test(id)) return null
  const intent = readAuthorityIntent(root)?.targets
  if (intent?.sourceIds.includes(id)) {
    if (intent.forgottenSourceIds?.includes(id) ?? (intent.reason === 'delete')) return 'forgotten'
    return savedSourceBlock(blockedFile(root, id)) ?? 'revised'
  }
  return savedSourceBlock(blockedFile(root, id))
}

/** Keep independent edits and historical facts whose old quotation alone was revoked. */
export function hasForgottenRecordSource(root, record) {
  const forgotten = someRecordSource(record, (id, ref) => {
    const kind = sourceRecallBlock(root, id)
    return kind === 'forgotten' || (kind === 'legacy' && record.status !== 'superseded' &&
      (ref.sourceId === undefined || legacyMessageSourceId(record, { ...ref, sourceId: undefined }) === id))
  })
  if (!forgotten || record.revision === 1) return forgotten
  const key = revocationKey({ id: record.id, projectKey: record.projectKey ?? null })
  const limit = readRevocationLedger(root).records.get(key)
  // A user may deliberately restore this exact structured record from Trash.
  return limit === undefined || record.revision <= limit.revision
}

export function canReadSource(root, id) {
  if (typeof id !== 'string' || !SOURCE_ID_PATTERN.test(id)) return false
  try {
    if (readAuthorityIntent(root)?.targets.sourceIds.includes(id)) return false
    return statSync(blockedFile(root, id), { throwIfNoEntry: false }) === undefined
  } catch (error) { return error?.code === 'ENOENT' }
}

export function blockSourceRecall(root, record, reason = 'legacy') {
  const ids = new Set((record?.sourceRefs ?? []).map(ref => ref?.sourceId)
    .filter(id => typeof id === 'string' && SOURCE_ID_PATTERN.test(id)))
  if (!ids.size) return
  const directory = sourceDir(root)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  for (const id of ids) {
    const file = blockedFile(root, id)
    if (!existsSync(file) || reason === 'forgotten' && savedSourceBlock(file) !== reason) {
      atomicWritePrivate(file, reason === 'legacy' ? '' : reason + '\n')
    }
  }
  const cache = join(root, SOURCE_PASSAGE_CACHE_DIR)
  try {
    if (lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) {
      unlinkSync(join(cache, SOURCE_PASSAGE_CACHE_KEY))
      syncDirectory(cache)
    }
  } catch { /* the original's durable block is authoritative even if its cache cannot be removed */ }
  // A retry may find a marker renamed before its directory was synced.
  syncDirectory(directory)
  syncDirectory(captureDir(root))
  syncDirectory(root)
}

/** A denied turn retains replay barriers and ids, without retaining originals. */
export function discardTurnSources(root, ids) {
  blockSourceRecall(root, { sourceRefs: ids.map(sourceId => ({ sourceId })) }, 'forgotten')
  const dir = sourceDir(root)
  for (const id of ids) {
    if (!SOURCE_ID_PATTERN.test(id)) continue
    for (const suffix of ['.json', '.json.gz']) {
      try { unlinkSync(join(dir, id + suffix)) }
      catch (error) { if (error?.code !== 'ENOENT') throw error }
    }
  }
  if (ids.length) fsyncDir(dir)
}

export function recallTaskLookup(root) {
  let tasks
  return id => {
    tasks ??= readJournal(tasksPath(root), TASK_ID_PATTERN)
    return tasks.corrupt ? null : tasks.map.get(id)
  }
}

export function readRecallSource(root, id, taskId, projectKey, lookup) {
  if (!canReadSource(root, id) || !TASK_ID_PATTERN.test(taskId)) return null
  const task = lookup(taskId)
  if (task?.projectKey !== projectKey || !task.sourceIds?.includes(id) || !['done', 'partial'].includes(task.status)) return null
  const source = readSource(root, id)
  return source?.projectKey === projectKey && source.sessionId === task.sessionId &&
    source.role === 'user' && source.sourceKind === 'user' ? { source, task } : null
}

/** Delete source files that are no longer referenced (explicit garbage collection). */
export function pruneSources(root, keepIds) {
  const dir = sourceDir(root)
  if (!existsSync(dir)) return 0
  const keep = new Set(Array.isArray(keepIds) ? keepIds : [])
  let removed = 0
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -5)
    if (keep.has(id)) continue
    if (!SOURCE_ID_PATTERN.test(id)) continue
    try {
      unlinkSync(join(dir, name))
      try { unlinkSync(join(dir, `${name}.gz`)) } catch { /* legacy inline source */ }
      removed += 1
    } catch {
      // Best effort.
    }
  }
  return removed
}

function tasksPath(root) {
  return join(captureDir(root), TASKS_FILE)
}

function compactTasks(file) {
  let size
  try {
    size = statSync(file).size
  } catch {
    return
  }
  if (size <= TASKS_COMPACT_BYTES) return
  const { map } = readJournal(file, TASK_ID_PATTERN)
  const lines = [...map.values()].map((task) => JSON.stringify(task)).join('\n')
  if (lines !== '') writeAtomic(file, `${lines}\n`)
}

/** Read a JSONL journal, tracking corrupt lines instead of pretending it is complete. */
function readJournal(file, pattern, strict = false) {
  const map = new Map()
  let corrupt = 0
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (strict && error?.code !== 'ENOENT') throw error
    return { map, corrupt }
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const value = JSON.parse(line)
      if (value === null || typeof value !== 'object' || typeof value.id !== 'string' || !pattern.test(value.id)) {
        corrupt += 1
        continue
      }
      const current = map.get(value.id)
      if (current === undefined || (value.revision ?? 1) >= (current.revision ?? 1)) map.set(value.id, value)
    } catch {
      corrupt += 1
    }
  }
  return { map, corrupt }
}

/** Journal health for the panel; corrupt lines are visible instead of silently dropped. */
export function captureJournalHealth(root) {
  const { corrupt } = readJournal(tasksPath(root), TASK_ID_PATTERN)
  return { corruptTasks: corrupt }
}

/** All latest task revisions, oldest first. */
export function readCaptureTasks(root) {
  const file = tasksPath(root)
  return [...readJournal(file, TASK_ID_PATTERN).map.values()]
    .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0))
}

/** Distinguish missing evidence from unreadable evidence when freezing a backup. */
export function readCaptureTaskJournal(root) {
  const { map, corrupt } = readJournal(tasksPath(root), TASK_ID_PATTERN, true)
  return { rows: [...map.values()], corrupt }
}

/** Remove denied text from every saved revision while keeping its call receipt. */
export function retireRestoredCaptureTasks(root, denied) {
  const ids = new Set()
  if (!denied.size) return ids
  const file = tasksPath(root)
  let text
  try { text = readFileSync(file, 'utf8') }
  catch (error) { if (error?.code === 'ENOENT') return ids; throw error }
  const lines = text.split('\n')
  const tasks = lines.map(line => {
    if (!line.trim()) return null
    let task
    try { task = JSON.parse(line) } catch { /* Report the unsafe snapshot below. */ }
    if (!TASK_ID_PATTERN.test(task?.id ?? '')) throw new Error('旧提炼记录无法核对，暂不能应用禁存凭据。')
    const sourceIds = Array.isArray(task.sourceIds) ? task.sourceIds : []
    const entries = Array.isArray(task.segment?.entries) ? task.segment.entries : []
    if (sourceIds.some(id => denied.has(id)) || entries.some(ref => denied.has(ref?.sourceId))) ids.add(task.id)
    return task
  })
  if (!ids.size) return ids
  const scalarFields = ['id','sessionId','projectKey','turnKey','revision','createdAt','updatedAt','attempts',
    'explicit','manual','lastCallAt','completedAt','automaticCallDay','automaticCallAt','automaticCalls','requestMaxTokens','resultFinishKind']
  const reservationFields = ['day','at','calendar','calls','state','promptTokens','outputTokens','totalTokens','actualTokens']
  const metadata = (object, keys) => Object.fromEntries(keys.filter(key =>
    ['string','number','boolean'].includes(typeof object?.[key])).map(key => [key,object[key]]))
  const sanitized = tasks.map((task,index) => {
    if (task === null || !ids.has(task.id)) return lines[index]
    const callState = CALL_STATES.includes(task.callState) && task.callState !== 'requested' ? task.callState : 'unknown'
    const reservation = task.budgetReservation
    return JSON.stringify({ ...metadata(task, scalarFields),
      sourceIds: (Array.isArray(task.sourceIds) ? task.sourceIds : []).filter(id=>SOURCE_ID_PATTERN.test(id)),
      status:'skipped', callState, revokedOnRestore:true, reason:'离线恢复已应用禁存记录',
      resultUsage:normalizeUsage(task.resultUsage),
      ...(task.route ? { route:metadata(task.route,['provider','model','reasoningEffort']) } : {}),
      ...(reservation ? { budgetReservation:{ ...metadata(reservation,reservationFields), usage:normalizeUsage(reservation.usage) } } : {}),
    })
  })
  const output = sanitized.join('\n')
  if (output !== text) atomicWritePrivate(file,output)
  return ids
}

/** Deterministic task id from its identity fields. */
export function captureTaskIdOf(input) {
  return `cap_${hash([input.sessionId, input.turnKey, input.segmentIndex, input.sourceIds.join(','), input.total].join('\u0000')).slice(0, 24)}`
}

/** Append a new task revision (full object) durably. */
export function writeCaptureTask(root, task) {
  const file = tasksPath(root)
  compactTasks(file)
  const previous = readJournal(file, TASK_ID_PATTERN).map.get(task.id)
  const next = {
    ...task,
    revision: previous === undefined ? 1 : (previous.revision ?? 1) + 1,
    createdAt: previous?.createdAt ?? task.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  }
  appendDurable(file, next)
  return next
}

/** Update task fields by id; a missing task is an error. */
export function updateCaptureTask(root, id, patch) {
  if (typeof id !== 'string' || !TASK_ID_PATTERN.test(id)) throw new Error('invalid capture task id')
  const current = readJournal(tasksPath(root), TASK_ID_PATTERN).map.get(id)
  if (current === undefined) throw new Error('capture task not found')
  return writeCaptureTask(root, { ...current, ...patch, id })
}

/** Deterministic turn-intake id from its sources. */
export function turnIdOf(input) {
  return `turn_${hash([input.sessionId, input.sourceIds.join(',')].join('\u0000')).slice(0, 24)}`
}

/** Persist an accepted turn synchronously, before any async route/segmentation. */
export function writeTurnIntake(root, intake) {
  const file = join(captureDir(root), TURNS_FILE)
  const previous = readJournal(file, TURN_ID_PATTERN).map.get(intake.id)
  const next = {
    ...intake,
    revision: previous === undefined ? 1 : (previous.revision ?? 1) + 1,
    createdAt: previous?.createdAt ?? intake.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  }
  appendDurable(file, next)
  return next
}

/** Latest turn intakes, oldest first, plus corrupt-line count. */
export function readTurnIntakes(root, { strict = false } = {}) {
  const file = join(captureDir(root), TURNS_FILE)
  const { map, corrupt } = readJournal(file, TURN_ID_PATTERN, strict)
  return {
    intakes: [...map.values()].sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0)),
    corrupt,
  }
}

export function deniedSourceIds(root) {
  const turns = readTurnIntakes(root, { strict: true })
  if (turns.corrupt) throw new Error('原文禁存记录有未确认的条目，暂不能安全读取原文。')
  const denied = noSaveSourceIds(turns.intakes)
  for (const id of readRevocationLedger(root).deniedSources) denied.add(id)
  return denied
}

export function noSaveSourceIds(intakes) {
  return new Set(intakes.filter(intake => intake.reason === NO_SAVE_REASON || intake.noSave === true)
    .flatMap(intake => Array.isArray(intake.sourceIds) ? intake.sourceIds : []))
}

/** Update one intake status durably. */
export function updateTurnIntake(root, id, patch) {
  if (typeof id !== 'string' || !TURN_ID_PATTERN.test(id)) throw new Error('invalid capture turn id')
  const file = join(captureDir(root), TURNS_FILE)
  const current = readJournal(file, TURN_ID_PATTERN).map.get(id)
  if (current === undefined) throw new Error('capture turn intake not found')
  return writeTurnIntake(root, { ...current, ...patch, id })
}

/** Deterministic supersede intent id. */
export function replacementIdOf(oldId, newId) {
  return `rep_${hash(`${oldId}\u0000${newId}`).slice(0, 24)}`
}

/** Persist the intent to replace `oldId` with `newId` before appending either. */
export function writeReplacementIntent(root, intent) {
  const file = join(captureDir(root), REPLACEMENTS_FILE)
  const previous = readJournal(file, REPLACEMENT_ID_PATTERN).map.get(intent.id)
  const next = { ...intent, status: intent.status ?? 'pending', revision: (previous?.revision ?? 0) + 1 }
  appendDurable(file, next)
  return next
}

/** Latest supersede intents. */
export function readReplacementIntents(root) {
  const file = join(captureDir(root), REPLACEMENTS_FILE)
  return [...readJournal(file, REPLACEMENT_ID_PATTERN).map.values()]
    .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0))
}

/**
 * Invalidate `old` through the store's normal update path, falling back to a
 * direct locked append of the same superseded revision when update fails. Both
 * paths are local and idempotent; the caller still owns the replace intent.
 */
export function supersedeRecord(store, old, scopes, now = Date.now()) {
  try {
    const next = store.update(old.id, { status: 'superseded', validTo: now }, scopes)
    if (next !== undefined) return next
  } catch {
    // Fall through to the atomic append path below.
  }
  try {
    return store.append(nextRevision(old, { status: 'superseded', validTo: now }, now))
  } catch {
    return undefined
  }
}

/**
 * Finish any supersede interrupted between appending the replacement and
 * invalidating the old record. Only local writes; no model call.
 * @returns {object[]} updated old records that callers should upsert into the index
 */
export function reconcileReplacements(root, store, now = Date.now()) {
  const intents = readReplacementIntents(root)
  const updated = []
  for (const intent of intents) {
    if (intent.status !== 'pending') continue
    const replacement = store.find(intent.newId, intent.scopes)
    const old = store.find(intent.oldId, intent.scopes)
    if (replacement === undefined) {
      writeReplacementIntent(root, { ...intent, status: 'aborted', reason: 'replacement record missing' })
      continue
    }
    if (old !== undefined && old.status !== 'deleted' && old.status !== 'superseded') {
      const next = supersedeRecord(store, old, intent.scopes, now)
      if (next === undefined) continue // Leave the intent pending for the next recovery attempt.
      updated.push(next)
    }
    writeReplacementIntent(root, { ...intent, status: 'done' })
  }
  return updated
}

/** Host-side error details do not settle a request that may have been sent. */
export function captureResultUnconfirmed(task) {
  return task.status === 'unknown' || ['requested', 'unknown'].includes(task.callState) ||
    (task.status === 'failed' && task.callState === 'completed' && ['error', 'aborted'].includes(task.resultFinishKind))
}

/**
 * Mark interrupted tasks after a restart. A request already marked `requested`
 * may have been billed, so it becomes `unknown` and is never retried
 * automatically. A completed result persisted before the crash replays locally;
 * a completed-but-unpersisted result becomes `unknown`, never `not-sent`.
 */
export function recoverCaptureTasks(root) {
  const tasks = readCaptureTasks(root)
  let recovered = 0
  for (const task of tasks) {
    if (task.status === 'failed' && task.callState === 'completed' && captureResultUnconfirmed(task)) {
      // Older builds sometimes treated an error code as a completed call.
      updateCaptureTask(root, task.id, {
        status: 'unknown',
        callState: 'unknown',
        reason: '旧版仅记录了宿主错误，模型结果未知；请确认后手动重试',
        ...(task.budgetReservation?.state === 'settled' ? {
          budgetReservation: { ...task.budgetReservation, state: 'reserved' },
        } : {}),
      })
      recovered += 1
      continue
    }
    if (task.status !== 'running') continue
    if (typeof task.resultText === 'string') {
      updateCaptureTask(root, task.id, {
        status: 'pending',
        callState: 'completed',
        replay: true,
        reason: '进程重启后本地重放已保存的模型结果',
      })
    } else if (task.callState === 'completed') {
      updateCaptureTask(root, task.id, {
        status: 'unknown',
        callState: 'unknown',
        reason: '模型已结束但结果未持久化，无法自动重放；请人工确认后重试',
      })
    } else if (task.callState === 'requested') {
      updateCaptureTask(root, task.id, {
        status: 'unknown',
        callState: 'unknown',
        reason: '提取请求发送后进程退出，结果未知；请确认后手动重试',
      })
    } else {
      updateCaptureTask(root, task.id, { status: 'pending', callState: 'not-sent', reason: '进程重启时尚未发送请求' })
    }
    recovered += 1
  }
  return recovered
}

/** Counts shown in the panel; every state is visible, not just failures. */
export function countCaptureTasks(tasks) {
  const counts = { total: 0, pending: 0, running: 0, done: 0, partial: 0, failed: 0, unknown: 0, skipped: 0 }
  for (const task of Array.isArray(tasks) ? tasks : []) {
    counts.total += 1
    if (Object.hasOwn(counts, task.status)) counts[task.status] += 1
  }
  return counts
}

function* compressCaptureFiles(root, dir, names) {
  let scanned = 0
  let compressed = 0
  let failed = 0
  let bytesBefore = 0
  let bytesAfter = 0
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    yield
    const file = join(dir, name)
    let value
    try {
      value = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    if (value === null || typeof value !== 'object') continue
    if (typeof value.text !== 'string') {
      bytesBefore += statSync(file).size
      try { bytesAfter += statSync(`${file}.gz`).size } catch { /* legacy */ }
      bytesAfter += statSync(file).size
      continue
    }
    scanned += 1
    bytesBefore += statSync(file).size
    const text = value.text
    const gzFile = `${file}.gz`
    const { text: _text, ...metadata } = value
    const next = {
      ...metadata,
      chars: text.length,
      compressed: true,
      textHash: createHash('sha256').update(text).digest('hex'),
      textBytes: Buffer.byteLength(text),
    }
    let published = false
    try {
      writeAtomic(gzFile, gzipSync(Buffer.from(text, 'utf8'), { level: 6 }))
      // Verify the compressed payload before publishing metadata that removes
      // the inline text: a truncated gzip must never make the source unreadable.
      const payloadBack = gunzipSync(readFileSync(gzFile)).toString('utf8')
      if (payloadBack !== text || createHash('sha256').update(payloadBack).digest('hex') !== next.textHash) {
        throw new Error('source gzip verification failed')
      }
      writeAtomic(file, `${JSON.stringify(next)}\n`)
      published = true
      const back = readSource(root, value.id)
      if (back === null || back.text !== text) throw new Error('source metadata verification failed')
      compressed += 1
      bytesAfter += statSync(file).size + statSync(gzFile).size
    } catch {
      failed += 1
      // If metadata was already published, restore the full original inline
      // record; otherwise the original file was never touched. Either way the
      // user's text remains readable.
      try {
        if (published) writeAtomic(file, `${JSON.stringify(value)}\n`)
        else unlinkSync(gzFile)
      } catch {
        // Best effort; the original inline file is still present on the
        // not-published path, and the caller keeps the failure count.
      }
    }
  }
  return { scanned, compressed, failed, bytesBefore, bytesAfter }
}

/** Transparently gzip legacy inline sources; ids and journals stay unchanged. */
export function compressCaptureSources(root) {
  const dir = sourceDir(root)
  const work = compressCaptureFiles(root, dir, existsSync(dir) ? readdirSync(dir) : [])
  for (let step = work.next(); ; step = work.next()) if (step.done) return step.value
}

/** Keep each source write synchronous and complete, and yield between sources. */
export async function compressCaptureSourcesInBatches(root, shouldContinue) {
  if (!shouldContinue()) return
  const dir = sourceDir(root)
  let names
  try { names = await readdir(dir) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  if (!shouldContinue()) return
  const work = compressCaptureFiles(root, dir, names)
  let checked = 0, deadline = performance.now() + 12
  for (const _ of work) {
    if (++checked >= 32 || performance.now() >= deadline) {
      await yieldToHost()
      if (!shouldContinue()) return
      checked = 0
      deadline = performance.now() + 12
    }
  }
}

/** Observable capture-storage footprint; no source text is returned. */
export function captureStorageStatus(root, verifiedSources) {
  const status = { sources: { count: 0, bytes: 0, ...verifiedSources }, tasks: 0, turns: 0, replacements: 0, bytes: 0 }
  const dir = sourceDir(root)
  if (verifiedSources === undefined && existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const size = statSync(join(dir, name)).size
        status.sources.count += 1
        status.sources.bytes += size
        try {
          status.sources.bytes += statSync(join(dir, `${name}.gz`)).size
        } catch {
          // Legacy inline sources have no .gz payload.
        }
      } catch {
        // A concurrently removed source is not an error.
      }
    }
  }
  const entries = [
    ['tasks', tasksPath(root)],
    ['turns', join(captureDir(root), TURNS_FILE)],
    ['replacements', join(captureDir(root), REPLACEMENTS_FILE)],
  ]
  for (const [key, file] of entries) {
    try {
      status[key] = readJournal(file, key === 'tasks' ? TASK_ID_PATTERN : key === 'turns' ? TURN_ID_PATTERN : REPLACEMENT_ID_PATTERN).map.size
      status.bytes += statSync(file).size
    } catch {
      // Missing ledgers count as zero.
    }
  }
  status.bytes += status.sources.bytes
  return status
}

/** Compact append-only ledgers while preserving the latest revision per id. */
export function compactCaptureLedgers(root) {
  const entries = [
    [join(captureDir(root), TURNS_FILE), TURN_ID_PATTERN, 256 * 1024],
    [join(captureDir(root), REPLACEMENTS_FILE), REPLACEMENT_ID_PATTERN, 256 * 1024],
  ]
  let compacted = 0
  for (const [file, pattern, threshold] of entries) {
    try {
      if (statSync(file).size <= threshold) continue
      const { map } = readJournal(file, pattern)
      const lines = [...map.values()].map((value) => JSON.stringify(value)).join('\n')
      if (lines !== '') writeAtomic(file, `${lines}\n`)
      compacted += 1
    } catch {
      // Missing or unreadable ledgers are left untouched.
    }
  }
  compactTasks(tasksPath(root))
  return compacted
}
