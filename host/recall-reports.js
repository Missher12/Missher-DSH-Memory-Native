/** Per-profile final recall reports; this directory is deliberately outside backup and export roots. */
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWritePrivate, replacePrivateCache, syncDirectory, withFileLock } from './persistence.js'
import { isValidProjectKey } from './paths.js'
import { readAuthorityIntent } from './authority-intent.js'
import { isKnowledgeFile, readKnowledgeSnapshot } from './knowledge.js'

const VERSION = 1
const MAX_REPORT_BYTES = 8 * 1024 * 1024
const INVALIDATED_FILE = 'invalidated-references.json'
const SESSION_INDEX_FILE = 'sessions-index.json'
const SESSION_INDEX_DIRTY_FILE = '.sessions-index-dirty'
const ANY_PROFILE = Symbol('authority revocation recovery')
const sessionKey = id => createHash('sha256').update(id).digest('hex')
// No extra transcript, titles, raw IDs or timestamps from other projects.
// Counters are advisory and bound to the same permissions as the receipt.
const usageKey = record => sessionKey(JSON.stringify([record.scope==='global' ? null : record.projectKey,record.id,record.revision]))
function rollup(value, previous = {}) {
  const counts = { ...previous }
  if (!value || value.outcome !== 'completed' || !Number.isFinite(value.at) || !value.turnKey) return counts
  const turn = sessionKey(value.turnKey)
  for (const question of value.questions) for (const hit of question.injected) {
    if (hit.kind==='source' || hit.kind==='knowledge') continue
    const key=usageKey({...hit,projectKey:value.projectKey})
    const last=counts[key]
    if (last?.turn===turn || last?.at>value.at) continue
    counts[key]={turn,at:value.at,count:(Number.isSafeInteger(last?.count)?last.count:0)+1}
  }
  return counts
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const uniqueStrings = values => [...new Set(values && typeof values[Symbol.iterator] === 'function' && typeof values !== 'string'
  ? [...values].filter(value => typeof value === 'string' && value !== '') : [])]
function uniqueRecordRevisions(values) {
  const revisions = new Map()
  const entries = values instanceof Map
    ? [...values].flatMap(([id, versions]) => [...versions].map(revision => ({ id, revision })))
    : values ?? []
  for (const value of entries) {
    if (!isObject(value) || typeof value.id !== 'string' || value.id === '' || !Number.isSafeInteger(value.revision) || value.revision < 1) continue
    if (!revisions.has(value.id)) revisions.set(value.id, new Set())
    revisions.get(value.id).add(value.revision)
  }
  return [...revisions].flatMap(([id, versions]) => [...versions].map(revision => ({ id, revision })))
}

const scopeLimitKey = (id, projectKey) => JSON.stringify([projectKey === undefined ? '*' : projectKey, id])
const validRevision = item => isObject(item) && typeof item.id === 'string' && Number.isSafeInteger(item.revision) && item.revision > 0
const validRevisionScope = item => item.projectKey == null || isValidProjectKey(item.projectKey)

function revisionLimits(values) {
  if (values instanceof Map) return values
  const limits = new Map()
  for (const item of values ?? []) {
    if (!validRevision(item) || !validRevisionScope(item)) continue
    const key = scopeLimitKey(item.id, item.projectKey)
    limits.set(key, Math.max(limits.get(key) ?? 0, item.revision))
  }
  return limits
}

export function recallReportSessionKey(sessionId) {
  return typeof sessionId === 'string' && sessionId !== '' ? sessionKey(sessionId) : null
}

export function recallReportReferences(report, { recordIds = [], recordRevisions = [], recordThrough = [], sourceIds = [] } = {},
  legacyNoteReferences) {
  const records = recordIds instanceof Set ? recordIds : new Set(uniqueStrings(recordIds))
  const sources = sourceIds instanceof Set ? sourceIds : new Set(uniqueStrings(sourceIds))
  const revisions = recordRevisions instanceof Map ? recordRevisions : new Map()
  if (!(recordRevisions instanceof Map)) {
    for (const { id, revision } of uniqueRecordRevisions(recordRevisions)) {
      if (!revisions.has(id)) revisions.set(id, new Set())
      revisions.get(id).add(revision)
    }
  }
  const through = revisionLimits(recordThrough)
  if (records.size === 0 && revisions.size === 0 && sources.size === 0 && through.size === 0) return false
  const visit = value => {
    if (Array.isArray(value)) return value.some(visit)
    if (!isObject(value)) return false
    if (typeof value.id === 'string') {
      if (records.has(value.id) || revisions.get(value.id)?.has(value.revision)) return true
      if (through.size) {
        const projectKey = value.scope === 'global' ? null : value.projectKey ?? report?.projectKey
        const legacyGlobal = value.scope === undefined && value.projectKey === undefined
          ? through.get(scopeLimitKey(value.id, null)) ?? 0 : 0
        const limit = Math.max(through.get(scopeLimitKey(value.id, projectKey)) ?? 0,
          through.get(scopeLimitKey(value.id)) ?? 0, legacyGlobal)
        if (limit && (!Number.isSafeInteger(value.revision) || value.revision <= limit)) return true
      }
    }
    if (value.kind === 'knowledge' && value.noteAuthority === undefined && legacyNoteReferences &&
        (records.size || revisions.size || through.size) && legacyNoteReferences(value.noteFile).some(visit)) return true
    for (const [key, nested] of Object.entries(value)) {
      if (key === 'id' && typeof nested === 'string' && records.has(nested)) return true
      if (key === 'sourceId' && typeof nested === 'string' && sources.has(nested)) return true
      if (visit(nested)) return true
    }
    return false
  }
  return visit(report)
}

function legacyNoteReader(root) {
  const resolved = new Map()
  return file => {
    if (!isKnowledgeFile(file)) return []
    if (!resolved.has(file)) {
      const refs = []
      try {
        const note = readKnowledgeSnapshot(root, file, { headerOnly: true })
        if (note.memoryId && (note.scope === 'global' || note.scope === 'project')) {
          // Legacy reports recorded the file only. A project note could be
          // attached to that project or to a shared memory.
          refs.push({ id: note.memoryId, scope: 'global', projectKey: null })
          if (note.scope === 'project') refs.push({ id: note.memoryId, scope: 'project', projectKey: note.projectKey })
        }
      } catch { /* Older reports may refer to files no longer present. */ }
      resolved.set(file, refs)
    }
    return resolved.get(file)
  }
}

const validContextUsage = usage => isObject(usage) &&
  [usage.at, usage.tokens, usage.items, usage.budget].every(value => Number.isSafeInteger(value) && value >= 0) &&
  usage.tokens <= usage.budget

const reportIdentity = report => report ? createHash('sha256')
  .update(JSON.stringify([report.turnKey, report.at, report.outcome])).digest('hex') : null

function finalizedReport(report) {
  const evidence = (item, injected = false) => isObject(item) && typeof item.id === 'string' &&
    Number.isSafeInteger(item.revision) && item.revision > 0 &&
    Array.isArray(item.sourceRefs) && item.sourceRefs.every(ref => isObject(ref) &&
      (ref.sourceId === undefined || ref.sourceId === null || typeof ref.sourceId === 'string')) &&
    (!injected || typeof item.text === 'string')
  const question = item => isObject(item) && typeof item.query === 'string' &&
    Array.isArray(item.hits) && item.hits.every(value => evidence(value)) &&
    Array.isArray(item.injected) && item.injected.every(value => evidence(value, true)) &&
    Array.isArray(item.notInjected) && item.notInjected.every(value => evidence(value)) &&
    typeof item.answerCoverage === 'string' && (item.answerExcerpt === null || typeof item.answerExcerpt === 'string')
  return isObject(report) && isValidProjectKey(report.projectKey) &&
    (report.outcome === 'completed' || report.outcome === 'aborted') &&
    Array.isArray(report.questions) && report.questions.every(question) &&
    (report.contextUsage === undefined || validContextUsage(report.contextUsage)) &&
    (report.localDeepRecall == null || isObject(report.localDeepRecall) && Array.isArray(report.localDeepRecall.queries) &&
      Number.isFinite(report.localDeepRecall.tokens) && Number.isFinite(report.localDeepRecall.limit))
}

function pendingReport(report) {
  return isObject(report) && report.outcome === 'pending' &&
    report.questions?.every(question => question.answerCoverage === 'pending' && question.answerExcerpt === null) === true &&
    finalizedReport({ ...report, outcome: 'completed' })
}

function validReport(report) { return finalizedReport(report) || pendingReport(report) }

function validEnvelope(value, expectedKey, profileIdentity) {
  return isObject(value) && value.version === VERSION && value.sessionKey === expectedKey &&
    (value.profileIdentity === profileIdentity || profileIdentity === ANY_PROFILE && typeof value.profileIdentity === 'string') &&
    isValidProjectKey(value.projectKey) &&
    validReport(value.report) && value.report.projectKey === value.projectKey
}

const validRevisionList = values => values === undefined || Array.isArray(values) && values.every(validRevision)
const emptyInvalidations = () => ({ recordIds: new Set(), recordRevisions: new Map(), recordThrough: new Map(), sourceIds: new Set() })

function readTombstones(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (!isObject(value) || value.version !== VERSION || !Array.isArray(value.recordIds) || !Array.isArray(value.sourceIds) ||
        !value.recordIds.every(id => typeof id === 'string') || !value.sourceIds.every(id => typeof id === 'string') ||
        !validRevisionList(value.recordRevisions) || !validRevisionList(value.recordThrough) ||
        !(value.recordThrough ?? []).every(validRevisionScope)) {
      throw new Error('recall report invalidation data is malformed')
    }
    const recordRevisions = new Map()
    for (const { id, revision } of value.recordRevisions ?? []) {
      if (!recordRevisions.has(id)) recordRevisions.set(id, new Set())
      recordRevisions.get(id).add(revision)
    }
    return { recordIds: new Set(value.recordIds), recordRevisions, recordThrough: revisionLimits(value.recordThrough),
      sourceIds: new Set(value.sourceIds) }
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyInvalidations()
    throw error
  }
}

function envelopeMatches(value, expectedKey, profileIdentity) {
  return validEnvelope(value, expectedKey, profileIdentity)
}

function indexBytes(sessions) {
  const items = JSON.stringify(sessions)
  return `{"version":${VERSION},"checksum":"${sessionKey(items)}","sessions":${items}}\n`
}

function readSessionIndex(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (!isObject(value) || value.version !== VERSION || !Array.isArray(value.sessions) ||
        (value.checksum !== undefined && value.checksum !== sessionKey(JSON.stringify(value.sessions))) ||
        !value.sessions.every(item => isObject(item) && /^[a-f0-9]{64}$/u.test(item.sessionKey) &&
          isValidProjectKey(item.projectKey) && Number.isFinite(item.at))) throw new Error('recall report index is malformed')
    return value.sessions
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

export function createRecallReportStore(root, profileIdentity) {
  const directory = join(root, 'recall-reports')
  const contextUsageDirectory = join(directory, 'context-usage')
  const lockFile = join(directory, '.reports.lock')
  const tombstoneFile = join(directory, INVALIDATED_FILE)
  const sessionIndexFile = join(directory, SESSION_INDEX_FILE)
  const sessionIndexDirtyFile = join(directory, SESSION_INDEX_DIRTY_FILE)
  const cache = new Map()
  const sessionStamps = new Map()
  let invalidated = emptyInvalidations()
  let invalidationStamp = null

  const references = (report, targets, legacy = legacyNoteReader(root)) => recallReportReferences(report, targets, legacy)
  // An interrupted write can still roll back. Mask its reports without caching their absence.
  const pendingTargets = () => readAuthorityIntent(root)?.targets
  const isPending = report => {
    const targets = pendingTargets()
    return targets !== undefined && references(report, targets)
  }

  function ensureDirectory() {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
  }

  function refreshInvalidations() {
    let stamp
    try {
      const stat = statSync(tombstoneFile, { bigint: true })
      stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      stamp = 'absent'
    }
    if (stamp === invalidationStamp) return
    invalidated = readTombstones(tombstoneFile)
    invalidationStamp = stamp
    const legacy = legacyNoteReader(root)
    for (const [key, value] of cache) {
      if (value && references(value.report, invalidated, legacy)) cache.set(key, null)
    }
  }

  function sessionIndexDirty() {
    try {
      const stat = lstatSync(sessionIndexDirtyFile)
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('recall report index marker is not a regular file')
      return true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      return false
    }
  }

  function clearSessionIndexDirty() {
    try { unlinkSync(sessionIndexDirtyFile) }
    catch (error) { if (error?.code !== 'ENOENT') return }
  }

  /** Caller holds the report lock. A dirty marker makes this the one repair scan. */
  function scanSessionsLocked() {
    refreshInvalidations()
    const sessions = []
    const legacy = legacyNoteReader(root)
    for (const name of readdirSync(directory)) {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue
      const file = join(directory, name), key = name.slice(0, -5)
      let stat
      try { stat = lstatSync(file) }
      catch (error) { if (error?.code === 'ENOENT') continue; throw error }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_REPORT_BYTES) continue
      let serialized
      try { serialized = readFileSync(file, 'utf8') }
      catch (error) { if (error?.code === 'ENOENT') continue; throw error }
      let value
      try { value = JSON.parse(serialized) }
      catch { continue }
      if (validEnvelope(value, key, profileIdentity) && !references(value.report, invalidated, legacy)) {
        sessions.push({ sessionKey: key, projectKey: value.projectKey,
          at: Number.isFinite(value.report.at) ? value.report.at : stat.mtimeMs })
      }
    }
    sessions.sort((left, right) => right.at - left.at)
    return sessions
  }

  function rebuildSessionIndexLocked() {
    const sessions = scanSessionsLocked()
    atomicWritePrivate(sessionIndexFile, indexBytes(sessions))
    clearSessionIndexDirty()
    return sessions
  }

  function readSessionIndexIfPresent() {
    let stat
    try { stat = lstatSync(sessionIndexFile) }
    catch (error) { if (error?.code === 'ENOENT') return null; throw error }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('recall report index is not a regular file')
    try { return readSessionIndex(sessionIndexFile) }
    catch (error) {
      if (error instanceof SyntaxError || error?.message === 'recall report index is malformed') return null
      throw error
    }
  }

  function ensureSessionIndex() {
    ensureDirectory()
    if (!sessionIndexDirty()) {
      const existing = readSessionIndexIfPresent()
      if (existing !== null) return existing
    }
    return withFileLock(lockFile, () => {
      if (!sessionIndexDirty()) {
        const existing = readSessionIndexIfPresent()
        if (existing !== null) return existing
      }
      return rebuildSessionIndexLocked()
    })
  }

  function readSession(key) {
    refreshInvalidations()
    const file = join(directory, `${key}.json`)
    let stamp
    try {
      const stat = lstatSync(file, { bigint: true })
      stamp = stat.isFile() && !stat.isSymbolicLink()
        ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : 'unsupported'
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      stamp = 'absent'
    }
    if (cache.has(key) && sessionStamps.get(key) === stamp) {
      const value = cache.get(key)
      return value && !isPending(value.report) ? value : null
    }
    let value = null
    try {
      const stat = lstatSync(file)
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_REPORT_BYTES) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (validEnvelope(parsed, key, profileIdentity) && !references(parsed.report, invalidated)) value = parsed
      }
    } catch { /* Missing and corrupt reports both memoize as absent. */ }
    cache.set(key, value)
    sessionStamps.set(key, stamp)
    return value && !isPending(value.report) ? value : null
  }

  function persistReport(sessionId, projectKey, report, pending = false) {
    const key = recallReportSessionKey(sessionId)
    const value = pending ? { ...report, outcome: 'pending' } : report
    const valid = pending ? pendingReport(value) : finalizedReport(value)
    if (key === null || !isValidProjectKey(projectKey) || !valid || value.projectKey !== projectKey) {
      throw new Error(pending
        ? 'pending report must be bound to its session project and contain no answer excerpt'
        : 'only a finalized report bound to its session project can be persisted')
    }
    const envelope = { version: VERSION, sessionKey: key, profileIdentity, projectKey, report: value }
    let serialized = `${JSON.stringify(envelope)}\n`
    if (Buffer.byteLength(serialized) > MAX_REPORT_BYTES) throw new Error('recall report exceeds the storage limit')
    ensureDirectory()
    return withFileLock(lockFile, () => {
      refreshInvalidations()
      if (isPending(value)) return false
      if (references(value, invalidated)) {
        cache.set(key, null)
        return false
      }
      // Read the previous generation under the same lock as the write.
      // Older writers use a separate dirty marker. A missing index is also
      // a repair signal understood by both versions.
      const sessions = (sessionIndexDirty() ? null : readSessionIndexIfPresent()) ?? scanSessionsLocked()
      // Read inside the writer lock. Old releases have just the most recent
      // detailed receipt, so only count what we can actually verify.
      try {
        const prior = readSession(key)
        const previous = prior?.projectKey===projectKey ? prior.injections ?? rollup(prior.report) : {}
        const injections=rollup(value,previous)
        const next=JSON.stringify({...envelope,injections})+'\n'
        if (Buffer.byteLength(next)<=MAX_REPORT_BYTES) {
          envelope.injections=injections
          serialized=next
        }
      } catch { /* A missing usage history must not block the primary receipt. */ }
      // First retire the previous index durably. A crash from here on can
      // leave an absent cache, never a stale list hiding a committed body.
      try { unlinkSync(sessionIndexFile) }
      catch (error) { if (error?.code !== 'ENOENT') throw error }
      syncDirectory(directory)
      atomicWritePrivate(join(directory, `${key}.json`), serialized)
      if (!pending && contextUsageDirectoryReady()) {
        try { unlinkSync(contextUsagePath(key)) }
        catch (error) { if (error?.code !== 'ENOENT') throw error }
      }
      const updated = sessions.filter(item => item.sessionKey !== key)
      updated.push({ sessionKey: key, projectKey, at: typeof value.at === 'number' ? value.at : Date.now() })
      updated.sort((left, right) => right.at - left.at)
      replacePrivateCache(sessionIndexFile, indexBytes(updated))
      clearSessionIndexDirty()
      cache.set(key, envelope)
      sessionStamps.delete(key)
      return true
    })
  }

  const contextUsagePath = key => join(contextUsageDirectory, `${key}.json`)

  function contextUsageDirectoryReady() {
    try { return lstatSync(contextUsageDirectory).isDirectory() }
    catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
  }

  function readContextUsage(key, projectKey) {
    try {
      if (!contextUsageDirectoryReady()) return null
      const file = contextUsagePath(key)
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null
      const row = JSON.parse(readFileSync(file, 'utf8'))
      if (row?.version !== VERSION || row.sessionKey !== key || row.profileIdentity !== profileIdentity ||
          row.projectKey !== projectKey || !validContextUsage(row.usage)) return null
      const detail = readSession(key)
      // A newly finalized detail already carries the exact usage for that turn.
      if (detail?.projectKey === projectKey && reportIdentity(detail.report) !== row.afterReport) return null
      return row.usage
    } catch { return null }
  }

  return {
    usageFor(records) {
      const keys = records.map(usageKey)
      const result = records.map(()=>null)
      const projects = new Set(records.map(r=>r.scope==='global' ? null : r.projectKey))
      if (!records.length) return result
      try {
        refreshInvalidations()
        if (pendingTargets()) return result
        for (const entry of ensureSessionIndex()) {
          if (!projects.has(null) && !projects.has(entry.projectKey)) continue
          const wasCached = cache.has(entry.sessionKey)
          const value = readSession(entry.sessionKey)
          if (!wasCached) { cache.delete(entry.sessionKey); sessionStamps.delete(entry.sessionKey) }
          if (!value || value.projectKey!==entry.projectKey) continue
          const counts = value.injections ?? rollup(value.report)
          for (const [i,key] of keys.entries()) {
            const item=counts[key], row=records[i]
            if (!Number.isSafeInteger(item?.count) || item.count<=0 || !Number.isFinite(item.at) ||
                row.status==='deleted' || references({projectKey:row.projectKey,items:[row]},invalidated)) continue
            result[i]={recallCount:(result[i]?.recallCount??0)+item.count,
              lastRecalledAt:Math.max(result[i]?.lastRecalledAt??0,item.at)}
          }
        }
      } catch { return records.map(()=>null) }
      return result
    },
    isInvalidated(report) {
      try {
        refreshInvalidations()
        return references(report, invalidated) || isPending(report)
      } catch { return true }
    },

    filterSourceRefs(sourceRefs) {
      try {
        refreshInvalidations()
        const sources = pendingTargets()?.sourceIds ?? []
        return Array.isArray(sourceRefs) ? sourceRefs.filter(ref => !isObject(ref) || typeof ref.sourceId !== 'string' ||
          !invalidated.sourceIds.has(ref.sourceId) && !sources.includes(ref.sourceId)) : []
      } catch { return [] }
    },

    get(sessionId, projectKey) {
      const key = recallReportSessionKey(sessionId)
      if (key === null || !isValidProjectKey(projectKey)) return null
      let value
      try { value = readSession(key) } catch { return null }
      return value?.projectKey === projectKey ? value.report : null
    },

    getContextUsage(sessionId, projectKey) {
      const key = recallReportSessionKey(sessionId)
      return key !== null && isValidProjectKey(projectKey) ? readContextUsage(key, projectKey) : null
    },

    writeContextUsage(sessionId, projectKey, usage) {
      const key = recallReportSessionKey(sessionId)
      if (key === null || !isValidProjectKey(projectKey) || !validContextUsage(usage)) return false
      ensureDirectory()
      return withFileLock(lockFile, () => {
        mkdirSync(contextUsageDirectory, { recursive: true, mode: 0o700 })
        if (!contextUsageDirectoryReady()) return false
        const detail = readSession(key)
        const afterReport = detail?.projectKey === projectKey ? reportIdentity(detail.report) : null
        const envelope = { version: VERSION, sessionKey: key, profileIdentity, projectKey, usage, afterReport }
        atomicWritePrivate(contextUsagePath(key), `${JSON.stringify(envelope)}\n`)
        return true
      })
    },

    has(sessionId) {
      const key = recallReportSessionKey(sessionId)
      if (key === null) return false
      try { return readSession(key) !== null } catch { return false }
    },

    listRecent(projectKey, limit = 20, offset = 0) {
      if (!isValidProjectKey(projectKey) || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) return []
      let entries
      try { refreshInvalidations(); entries = ensureSessionIndex() } catch { return [] }
      const legacy = legacyNoteReader(root)
      return entries.filter(item => item.projectKey === projectKey).sort((a, b) => b.at - a.at).slice(offset, offset + limit)
        .flatMap(item => {
          try {
            const file = join(directory, `${item.sessionKey}.json`)
            const stat = lstatSync(file)
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_REPORT_BYTES) return []
            const value = JSON.parse(readFileSync(file, 'utf8'))
            if (!validEnvelope(value, item.sessionKey, profileIdentity) || value.projectKey !== projectKey ||
                references(value.report, invalidated, legacy) || isPending(value.report)) return []
            return [{ sessionKey: item.sessionKey, projectKey, at: item.at, report: value.report }]
          } catch { return [] }
        })
    },

    listProjects() {
      let entries
      try { refreshInvalidations(); entries = ensureSessionIndex() } catch { return [] }
      return [...new Set(entries.map(item => item.projectKey))].filter(key => this.listRecent(key, 1).length > 0)
    },

    write(sessionId, projectKey, report) {
      return persistReport(sessionId, projectKey, report)
    },

    writePending(sessionId, projectKey, report) {
      return persistReport(sessionId, projectKey, report, true)
    },

    invalidateReferences({ recordIds = [], recordRevisions = [], recordThrough = [], sourceIds = [] } = {}) {
      const targets = { recordIds: uniqueStrings(recordIds), recordRevisions: uniqueRecordRevisions(recordRevisions),
        recordThrough: revisionLimits(recordThrough), sourceIds: uniqueStrings(sourceIds) }
      if (!targets.recordIds.length && !targets.recordRevisions.length && !targets.recordThrough.size && !targets.sourceIds.length) return new Set()
      ensureDirectory()
      return withFileLock(lockFile, () => {
        refreshInvalidations()
        const previous = (sessionIndexDirty() ? null : readSessionIndexIfPresent()) ?? rebuildSessionIndexLocked()
        for (const id of targets.recordIds) invalidated.recordIds.add(id)
        for (const { id, revision } of targets.recordRevisions) {
          if (!invalidated.recordRevisions.has(id)) invalidated.recordRevisions.set(id, new Set())
          invalidated.recordRevisions.get(id).add(revision)
        }
        for (const [key, revision] of targets.recordThrough) {
          invalidated.recordThrough.set(key, Math.max(invalidated.recordThrough.get(key) ?? 0, revision))
        }
        for (const id of targets.sourceIds) invalidated.sourceIds.add(id)
        atomicWritePrivate(tombstoneFile, `${JSON.stringify({
          version: VERSION,
          recordIds: [...invalidated.recordIds],
          recordRevisions: [...invalidated.recordRevisions].flatMap(([id, versions]) => [...versions].map(revision => ({ id, revision }))),
          recordThrough: [...invalidated.recordThrough].map(([key, revision]) => {
            const [projectKey, id] = JSON.parse(key)
            return { id, revision, ...(projectKey === '*' ? {} : { projectKey }) }
          }),
          sourceIds: [...invalidated.sourceIds],
        })}\n`)
        invalidationStamp = null
        refreshInvalidations()

        const removed = new Set()
        const legacy = legacyNoteReader(root)
        for (const name of readdirSync(directory)) {
          if (!name.endsWith('.json') || name === INVALIDATED_FILE || name === SESSION_INDEX_FILE) continue
          const key = name.slice(0, -5)
          const file = join(directory, name)
          const stat = lstatSync(file)
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('recall report directory contains an unsupported entry')
          let envelope
          try {
            if (stat.size <= MAX_REPORT_BYTES) envelope = JSON.parse(readFileSync(file, 'utf8'))
          } catch { /* Unknown reports are deleted conservatively during a forget operation. */ }
          if (!/^[a-f0-9]{64}$/u.test(key) || !envelopeMatches(envelope, key, profileIdentity) ||
              references(envelope.report, targets, legacy)) {
            unlinkSync(file)
            removed.add(key)
            cache.set(key, null)
            sessionStamps.delete(key)
          }
        }
        if (removed.size > 0) {
          const sessions = previous.filter(item => !removed.has(item.sessionKey))
          atomicWritePrivate(sessionIndexFile, indexBytes(sessions))
        }
        if (removed.size > 0) syncDirectory(directory)
        return removed
      })
    },
  }
}

/** Store recovery can retire reports before any session or host hooks are loaded. */
export function invalidateStoredRecallReports(root, targets) {
  return createRecallReportStore(root, ANY_PROFILE).invalidateReferences(targets)
}

/** Older builds recorded the scope of permanent deletion in report invalidations. */
export function legacyPurgedScopes(root, ids, permanentRevision) {
  const { recordThrough } = readTombstones(join(root, 'recall-reports', INVALIDATED_FILE))
  const rows = []
  for (const [key, revision] of recordThrough) {
    if (revision !== permanentRevision) continue
    const [projectKey, id] = JSON.parse(key)
    if (projectKey !== '*' && ids.has(id)) rows.push({ id, projectKey, revision, at:0 })
  }
  return rows
}
