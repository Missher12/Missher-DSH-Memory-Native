/**
 * Settings → Memory panel wire contract and pure panel operations.
 *
 * The Host exposes the panel over the Typert Remote gateway (`dshMemory/*`).
 * No Typert code generator runs for this plugin, so the protocol used here is
 * the documented source-reflection mode: one public instance method per
 * endpoint, one `input` argument carrying the request object. The Client half
 * generates matching descriptors from the same table (strict codecs are required for
 * `$mount`; they are not used for boundary parsing in source mode).
 *
 * Everything in this module is pure with respect to Cordis: it receives the
 * existing `MemoryStore` / `MemoryIndex` instances and never owns them, so the
 * capture pipeline and the panel always read and write the same authority.
 *
 * @module dsh-memory/host/remote-contract
 */

import { PANEL_RESULT_TYPES } from './panel-methods.js'
import { statSync } from 'node:fs'

import { isBackupFormat } from './backup.js'
import { hotRecord } from './cache-records.js'
import { isValidProjectKey, scopePaths } from './paths.js'
import { deriveProfile } from './profile.js'
import { memoryHealth } from './health.js'
import { buildKnowledgeGraph, listKnowledgeNotes, promoteMemoryToKnowledge, readKnowledgeNote, saveKnowledgeNote } from './knowledge.js'
import { knowledgeAuthority, withKnowledgeWriter } from './knowledge-authority.js'
import { deriveProjectBrief } from './project-brief.js'
import { readMaintenance } from './maintenance.js'
import { mergeConfigObjects, settingsToConfig, SETTING_FIELDS } from './settings.js'
import {
  exportKnowledgeToVault,
  exportToObsidian,
  importFromObsidian,
  importKnowledgeFromVault,
  listVaultKnowledgeNotes,
  readSyncSummary,
  writeSyncSummary,
} from './obsidian.js'
import { computeUsageSummary, localDayKey } from './usage-log.js'
import { tokenize } from './tokenize.js'
import { isValidMemoryId, MEMORY_KINDS } from './records.js'
import { forgetSourcePassage } from './source-passages.js'

export { localDayKey }

/** Package identity shared by the client contribution and diagnostics. */
export const PANEL_PACKAGE = '@missher/dsh-memory'
/** Cordis service key and Typert Remote namespace. */
export const PANEL_SERVICE = 'dshMemory'
export const PANEL_NAMESPACE = 'dshMemory'
/** Every endpoint the panel mounts, in declaration order. */
export const PANEL_METHODS = Object.freeze(Object.keys(PANEL_RESULT_TYPES))
/** Maximum records returned by one `list` call. */
export const PANEL_LIMIT = Object.freeze({ default: 100, max: 200 })
/** Statuses the panel can filter on (tombstones stay hidden). */
export const PANEL_FILTER_STATUSES = Object.freeze(['active', 'candidate', 'archived', 'superseded', 'deleted'])
/** Statuses a panel edit may write; deletion has its own endpoint. */
export const PANEL_PATCH_STATUSES = Object.freeze(['active', 'candidate', 'archived'])
/** Fields a panel edit may change. */
export const PANEL_PATCH_FIELDS = Object.freeze(['content', 'topic', 'tags', 'status', 'importance', 'pinned'])
/** Query length bound; the panel sends trimmed user text. */
export const PANEL_QUERY_LIMIT = 200

/** A request the panel can fix; the message is shown to the user as-is. */
export class PanelInputError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PanelInputError'
    this.code = 'invalid-input'
  }
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function optionalText(value, field, limit) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new PanelInputError(`${field} must be a string`)
  const text = value.trim().slice(0, limit)
  return text === '' ? undefined : text
}

function optionalInteger(value, field, fallback, min, max) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new PanelInputError(`${field} must be a number`)
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/**
 * Resolve the scope selector of a request.
 * @param {unknown} raw
 * @returns {{ scope: 'global' | 'project', projectKey: string | null }}
 */
export function normalizeScope(raw) {
  const input = asObject(raw)
  const scope = input.scope === 'global' ? 'global' : input.scope === 'project' || input.scope === undefined ? 'project' : null
  if (scope === null) throw new PanelInputError('scope must be "project" or "global"')
  if (scope === 'global') return { scope: 'global', projectKey: null }
  const key = input.projectKey
  if (key === undefined || key === null || key === '') return { scope: 'project', projectKey: null }
  if (!isValidProjectKey(key)) throw new PanelInputError('projectKey is not a valid project key')
  return { scope: 'project', projectKey: key }
}

/** Latest modification time of a project's authority file, or 0 when absent. */
function projectTouchedAt(root, projectKey) {
  try {
    return statSync(scopePaths(root, 'project', projectKey).file).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Best current project: the project whose authority file was touched last.
 * Capture only writes for the active project, so this tracks the workspace
 * the user is actually working in without depending on a UI service.
 * @param {{ listProjects: () => string[], root: string }} store
 * @returns {string | null}
 */
export function currentProjectKey(store) {
  const root = store.root
  const keys = store.listProjects()
  let best = null
  let bestTime = -1
  for (const key of keys) {
    const time = projectTouchedAt(root, key)
    if (time > bestTime) {
      best = key
      bestTime = time
    }
  }
  return best
}

/** Project one internal record into the panel's JSON shape. */
export function projectRecord(record) {
  return {
    id: record.id,
    kind: record.kind,
    scope: record.scope,
    projectKey: record.projectKey ?? null,
    content: record.content,
    topic: record.topic ?? null,
    tags: Array.isArray(record.tags) ? [...record.tags] : [],
    confidence: typeof record.confidence === 'number' ? record.confidence : 0.5,
    importance: typeof record.importance === 'number' ? record.importance : 0.5,
    status: record.status,
    pinned: record.pinned === true,
    revision: record.revision,
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
    observedAt: record.observedAt ?? null,
    validFrom: record.validFrom ?? null,
    validTo: record.validTo ?? null,
    recallCount: record.recallCount ?? 0,
    lastRecalledAt: record.lastRecalledAt ?? null,
    supersedesId: record.supersedesId ?? null,
  }
}

/**
 * Filtered projection of one scope, optionally ranked by the shared index.
 * @param {{ store: object, index: object }} backend
 * @param {unknown} raw
 */
export function listMemories(backend, raw) {
  const input = asObject(raw)
  const { scope, projectKey } = normalizeScope(input)
  const status = optionalText(input.status, 'status', 40)
  if (status !== undefined && !PANEL_FILTER_STATUSES.includes(status)) {
    throw new PanelInputError(`status must be one of ${PANEL_FILTER_STATUSES.join(', ')}`)
  }
  const kind = optionalText(input.kind, 'kind', 40)
  if (kind !== undefined && !MEMORY_KINDS.includes(kind)) {
    throw new PanelInputError(`kind must be one of ${MEMORY_KINDS.join(', ')}`)
  }
  const topic = optionalText(input.topic, 'topic', 48)
  const query = optionalText(input.query, 'query', PANEL_QUERY_LIMIT)
  const limit = optionalInteger(input.limit, 'limit', PANEL_LIMIT.default, 1, PANEL_LIMIT.max)
  const offset = optionalInteger(input.offset, 'offset', 0, 0, 100000)
  const resolvedProjectKey = scope === 'project' ? (projectKey ?? currentProjectKey(backend.store)) : null

  const empty = scope === 'project' && resolvedProjectKey === null
  const statuses = status === undefined ? PANEL_FILTER_STATUSES.filter(value => value !== 'deleted') : [status]
  let page
  if (!empty && query !== undefined && status !== 'deleted') {
    const ranked = backend.index.searchPage(query, { statuses, scopes:[scope], projectKey:resolvedProjectKey,
      kinds:kind ? [kind] : null, topic, now:Date.now(), limit, offset })
    page = { ...ranked, rows:ranked.hits.map(hit => hit.record) }
  } else {
    const store = backend.store
    const view = empty ? {rows:[]} : store.orderedView?.(scope, resolvedProjectKey) ??
      { rows:store.list(scope, resolvedProjectKey, { includeDeleted:true }) }
    const needle = query?.toLowerCase()
    let group = view.browse
    if (!group || group.status !== status || group.kind !== kind || needle !== undefined) {
      const kindCounts = {}, topics = new Map(), rows = []
      for (const record of view.rows) {
        const meta = hotRecord(record)
        if (!statuses.includes(meta.status) || (needle && !String(record.content ?? '').toLowerCase().includes(needle))) continue
        if (MEMORY_KINDS.includes(meta.kind)) kindCounts[meta.kind] = (kindCounts[meta.kind] ?? 0) + 1
        if (kind && kind !== meta.kind) continue
        const name = typeof meta.topic === 'string' && meta.topic ? meta.topic : null
        if (!topics.has(name)) topics.set(name, [])
        topics.get(name).push(record)
        rows.push(record)
      }
      const topicCounts = Object.fromEntries(Array.from(topics, ([name, items]) => [name ?? '__none__', items.length]))
      topicCounts.__none__ = (topics.get(null)?.length ?? 0) + (topics.get('__none__')?.length ?? 0)
      group = { status, kind, rows, topics, kindCounts, topicCounts }
      if (needle === undefined) view.browse = group
    }
    const rows = topic === undefined ? group.rows : group.topics.get(topic === '__none__' ? null : topic) ?? []
    page = { ...group, total:rows.length, rows:rows.slice(offset,offset+limit) }
  }
  return {
    scope, projectKey:resolvedProjectKey, currentProjectKey:empty ? null : currentProjectKey(backend.store),
    items:page.rows.map(projectRecord), shown:page.rows.length, total:page.total, offset,
    kindCounts:{ preference:0, fact:0, decision:0, episode:0, ...page.kindCounts },
    topicCounts:{ __none__:0, ...page.topicCounts },
  }
}

/**
 * Header counters and read-only capture/injection state.
 * @param {{ store: object, config: object }} backend
 */
/** Durable capture queue counts (pending/unknown/failed are separate). */
export function captureStatus(backend, input) {
  return typeof backend.getCaptureStatus === 'function'
    ? input?.inspect === true ? backend.getCaptureStatus({ inspect:true }) : backend.getCaptureStatus()
    : { counts: { total: 0, pending: 0, running: 0, done: 0, partial: 0, failed: 0, unknown: 0, skipped: 0 }, tasks: [] }
}

/** Explicit retry of a failed/unknown capture task; never automatic. */
export function captureRetry(backend, raw) {
  const input = asObject(raw)
  const taskId = typeof input.taskId === 'string' ? input.taskId : ''
  if (taskId === '') throw new PanelInputError('taskId is required')
  if (typeof backend.retryCapture !== 'function') throw new PanelInputError('capture retry is unavailable')
  const result = backend.retryCapture(taskId, {
    confirmUnknown: input.confirmUnknown === true,
    ...(input.localOnly === true ? {localOnly:true} : {}),
    ...(Number.isSafeInteger(input.expectedRevision) ? { expectedRevision: input.expectedRevision } : {}),
    ...(input.singleRequest === true ? { singleRequest: true, maxOutputTokens: input.maxOutputTokens } : {}),
  })
  if (result === null || typeof result !== 'object' || result.ok !== true) {
    throw new PanelInputError(result?.reason ?? 'capture task could not be retried')
  }
  return result
}

export function computeStats(backend, raw, trustedSessionProjectKey = null) {
  const input = asObject(raw)
  const { scope, projectKey } = normalizeScope(input)
  const sessionId = optionalText(input.sessionId, 'sessionId', 180)
  const matches = sessionId !== undefined && isValidProjectKey(trustedSessionProjectKey) &&
    (projectKey === null || projectKey === trustedSessionProjectKey)
  const contextUsage = matches ? (backend.getContextUsage?.(sessionId, trustedSessionProjectKey) ?? null) : null
  if (input.sessionOnly === true) {
    return {
      injectEnabled: backend.config?.inject?.enabled === true,
      contextUsage,
      lastRecall: matches ? (backend.getLastRecall?.(sessionId, projectKey) ?? null) : null,
    }
  }
  const aggregate = typeof backend.store.aggregateStats === 'function' ? backend.store.aggregateStats() : null
  let total = aggregate?.total ?? 0
  let deleted = aggregate?.deleted ?? 0
  const counts = aggregate === null ? { active: 0, candidate: 0, archived: 0, superseded: 0 }
    : Object.fromEntries(['active', 'candidate', 'archived', 'superseded'].map(status => [status, aggregate.statusCounts.get(status) ?? 0]))
  const kinds = aggregate === null ? { preference: 0, fact: 0, decision: 0, episode: 0 }
    : Object.fromEntries(['preference', 'fact', 'decision', 'episode'].map(kind => [kind, aggregate.kinds.get(kind) ?? 0]))
  let confidenceSum = aggregate?.confidenceSum ?? 0
  let confidenceCount = aggregate?.confidenceCount ?? 0
  let lastCapturedAt = aggregate?.lastCapturedAt ?? 0
  let projectKeys = aggregate?.projectKeys
  let browseableProjectKeys = Array.isArray(aggregate?.browseableProjectKeys) ? aggregate.browseableProjectKeys : null
  if (aggregate === null) {
    const browseable = new Set()
    for (const item of backend.store.listAll({ includeDeleted: true })) {
      const record = hotRecord(item)
      if (record.status === 'deleted') { deleted += 1; continue }
      total += 1
      if (record.scope === 'project' && isValidProjectKey(record.projectKey)) browseable.add(record.projectKey)
      if (Object.hasOwn(counts, record.status)) counts[record.status] += 1
      if (Object.hasOwn(kinds, record.kind) && (record.status === 'active' || record.status === 'candidate')) kinds[record.kind] += 1
      if (record.status === 'active' || record.status === 'candidate') {
        if (typeof record.confidence === 'number' && Number.isFinite(record.confidence)) {
          confidenceSum += record.confidence
          confidenceCount += 1
        }
      }
      const at = typeof record.updatedAt === 'number' ? record.updatedAt : record.observedAt
      if (typeof at === 'number' && at > lastCapturedAt) lastCapturedAt = at
    }
    browseableProjectKeys = [...browseable]
  }
  projectKeys ??= backend.store.listProjects()
  browseableProjectKeys ??= projectKeys.filter(key => backend.store.list('project', key).length > 0)
  const mostRecentlyTouched = currentProjectKey(backend.store)
  const fallbackProject = browseableProjectKeys.includes(mostRecentlyTouched)
    ? mostRecentlyTouched
    : browseableProjectKeys[0] ?? null
  const current = isValidProjectKey(trustedSessionProjectKey) ? trustedSessionProjectKey : fallbackProject
  const maintenance = backend.root ? readMaintenance(backend.root) : null
  const settingsIssue = backend.getSettingsIssue?.() ?? null
  const captureState = backend.getCaptureStatus?.({ includeTasks: false })
  const healthChecks = backend.getHealthChecks?.(captureState) ?? {}
  return {
    acceleration: { query: backend.index?.queryMetrics, order: backend.store.orderMetrics },
    health: memoryHealth({ isolation: backend.isolation, settingsIssue, maintenance, capture: captureState?.counts, store: backend.store, total, deleted, checks: healthChecks }),
    active: counts.active,
    candidate: counts.candidate,
    archived: counts.archived,
    superseded: counts.superseded,
    total,
    deleted,
    projects: projectKeys.length,
    projectKeys,
    browseableProjectKeys,
    kinds,
    currentProjectKey: current,
    scope,
    projectKey: scope === 'project' ? (projectKey ?? current) : null,
    avgConfidence: confidenceCount === 0 ? null : Math.round((confidenceSum / confidenceCount) * 100) / 100,
    lastCapturedAt: lastCapturedAt === 0 ? null : lastCapturedAt,
    maintenance,
    idleMaintenance: backend.getIdleStatus?.() ?? null,
    settingsIssue,
    lastInjection: typeof backend.getLastInjection === 'function' ? backend.getLastInjection() : null,
    contextUsage,
    lastExtraction: typeof backend.getLastExtraction === 'function' ? backend.getLastExtraction() : null,
    lastRecall: typeof backend.getLastRecall === 'function' ? backend.getLastRecall(sessionId, input.projectKey) : null,
    semantic: backend.getSemanticStatus?.() ?? null,
    usage: computeUsageSummary(backend.root),
    capture: captureState?.counts ?? null,
    captureTimings: captureState?.timings ?? null,
    captureStoppedPartial: captureState?.stoppedPartial ?? 0,
    captureBudget: captureState?.budget ?? null,
    captureStorage: captureState?.storage ?? null,
    captureStorageState: captureState?.storageState ?? null,
    captureEnabled: backend.config?.capture?.enabled === true,
    captureAutoRetry: backend.config?.capture?.autoRetry === true,
    injectEnabled: backend.config?.inject?.enabled === true,
    injectMaxTokens: backend.config?.inject?.maxTokens ?? null,
    injectOpeningProjectKey: backend.config?.inject?.openingProjectKey ?? null,
    retentionEpisodeDays: backend.config?.retention?.episodeDays ?? null,
    maintenanceEnabled: backend.config?.maintenance?.enabled === true,
    obsidianAutoSync: backend.config?.obsidian?.autoSync === true,
    obsidianVaultPath: backend.config?.obsidian?.vaultPath ?? null,
    obsidianFolder: backend.config?.obsidian?.folder ?? 'DSH Memory',
  }
}

/** Build the live project brief without implicit project selection. */
export function projectBrief(backend, raw) {
  const input = asObject(raw)
  if (!isValidProjectKey(input.projectKey)) throw new PanelInputError('projectKey is required and must be valid')
  const limit = input.limit === undefined || input.limit === null ? 100 : input.limit
  const offset = input.offset === undefined || input.offset === null ? 0 : input.offset
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new PanelInputError('limit must be an integer from 1 to 200')
  if (!Number.isSafeInteger(offset) || offset < 0) throw new PanelInputError('offset must be a nonnegative safe integer')
  try {
    if (input.relatedTo != null && !isValidMemoryId(input.relatedTo)) throw new PanelInputError('invalid memory id')
    const page = deriveProjectBrief(backend.store, { projectKey: input.projectKey, limit, offset, now: Date.now(),
      directory: input.directory === true, topic: typeof input.topic === 'string' ? input.topic : null,
      topics: backend.projectTopics, relatedTo: input.relatedTo })
    if (input.directory === true && !input.relatedTo && !offset && backend.continuity) {
      const summary = backend.continuity.summary(input.projectKey, typeof input.topic === 'string' ? input.topic : '')
      if (summary) page.handoff = summary
    }
    return page
  } catch (error) {
    throw new PanelInputError(error instanceof Error ? error.message : String(error))
  }
}

const DAY_MS = 86_400_000

/**
 * Daily memory activity for the panel's contribution-style heatmap.
 * Counts non-tombstone records by their last update time inside the window.
 * @param {{ store: object }} backend
 * @param {unknown} raw
 */
export function computeActivity(backend, raw) {
  const input = asObject(raw)
  const { scope, projectKey } = normalizeScope(input)
  const days = optionalInteger(input.days, 'days', 371, 30, 730)
  const resolvedProjectKey = scope === 'project' ? (projectKey ?? currentProjectKey(backend.store)) : null
  if (scope === 'project' && resolvedProjectKey === null) {
    return { scope, projectKey: null, days: [], total: 0, activeDays: 0 }
  }
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const start = today.getTime() - (days - 1) * DAY_MS
  const buckets = new Map()
  let total = 0
  if (typeof backend.store.activitySummary === 'function') {
    const firstDay = localDayKey(start)
    for (const summary of backend.store.activitySummary(scope, resolvedProjectKey)) {
      if (summary.date < firstDay) continue
      buckets.set(summary.date, summary)
      total += summary.count
    }
  } else {
    for (const record of backend.store.list(scope, resolvedProjectKey)) {
      if (record.status === 'deleted') continue
      const at = typeof record.updatedAt === 'number' ? record.updatedAt : record.observedAt
      if (typeof at !== 'number' || at < start) continue
      const key = localDayKey(at)
      const bucket = buckets.get(key) ?? { date: key, count: 0, preference: 0, fact: 0, decision: 0, episode: 0 }
      bucket.count += 1
      if (Object.hasOwn(bucket, record.kind)) bucket[record.kind] += 1
      buckets.set(key, bucket)
      total += 1
    }
  }
  const list = [...buckets.values()].sort((left, right) => left.date.localeCompare(right.date))
  return { scope, projectKey: resolvedProjectKey, days: list, total, activeDays: list.length }
}

/**
 * L3 profile: evidence-backed traits derived from preference/decision records.
 * @param {{ store: object }} backend
 * @param {unknown} raw
 */
export function computeProfile(backend, raw) {
  const input = asObject(raw)
  const limit = optionalInteger(input.limit, 'limit', 10, 1, 50)
  return typeof backend.getProfile === 'function'
    ? backend.getProfile(limit, Date.now())
    : deriveProfile(backend.store.listAll(), { limit, now: Date.now() })
}

/**
 * Persist user-editable settings; the activation callback re-resolves config
 * and swaps it into the live capture/recall pipeline.
 * @param {{ applySettings?: Function, config: object }} backend
 * @param {unknown} raw
 */
export function updateSettings(backend, raw) {
  const input = asObject(raw)
  const structured = Object.hasOwn(input, 'changes')
  if (structured) {
    for (const field of Object.keys(input)) {
      if (field !== 'changes' && field !== 'expected') throw new PanelInputError(`settings has unsupported field: ${field}`)
    }
  }
  const source = structured ? asObject(input.changes) : input
  function validate(values, expected = false) {
    for (const [field, value] of Object.entries(values)) {
      if (!Object.hasOwn(SETTING_FIELDS, field)) throw new PanelInputError(`settings has unsupported field: ${field}`)
      const [, , type, limits] = SETTING_FIELDS[field]
      if (type === 'project') {
        if (value !== null && !isValidProjectKey(value)) throw new PanelInputError('injectOpeningProjectKey must identify one project or be null')
        continue
      }
      if (expected && field === 'obsidianVaultPath' && value === null) continue
      if (typeof value !== type || type === 'number' && !Number.isFinite(value)) throw new PanelInputError(`${field} must be a ${type}`)
      if (type === 'number' && (!Number.isInteger(value) || value < limits.min || value > limits.max)) {
        throw new PanelInputError(`${field} must be a whole number in range`)
      }
      if (type === 'string' && value.length > limits.max) throw new PanelInputError(`${field} is too long`)
    }
    return { ...values }
  }
  const patch = validate(source)
  if (!Object.keys(patch).length) throw new PanelInputError('settings patch must change at least one field')
  const expected = structured ? validate(asObject(input.expected), true) : undefined
  if (typeof backend.applySettings !== 'function') throw new PanelInputError('settings are read-only')
  const saved = backend.applySettings(patch, expected)
  if (saved?.settingsConflict) {
    const config = mergeConfigObjects(backend.config ?? {}, settingsToConfig(saved.current))
    const values = Object.fromEntries(Object.entries(SETTING_FIELDS).map(([field,[group, key]]) => [field, config[group]?.[key]]))
    values.obsidianVaultPath ??= ''
    values.injectOpeningProjectKey ??= null
    return {
      conflict: true,
      conflicts: saved.conflicts,
      currentValues: Object.fromEntries(saved.conflicts.map(({ field }) => [field, values[field]])),
    }
  }
  return {
    settings: saved,
    injectMaxTokens: backend.config?.inject?.maxTokens ?? null,
    retentionEpisodeDays: backend.config?.retention?.episodeDays ?? null,
  }
}

/** Export every current record as a JSON payload the panel can download. */
export function exportData(backend) {
  return backend.store.exportData()
}

/** Import a previously exported payload; newer revisions win, the index is rebuilt. */
export function importData(backend, raw) {
  const input = asObject(raw)
  const payload = input.payload
  if (payload === null || typeof payload !== 'object') throw new PanelInputError('payload must be an export object')
  const dryRun = input.dryRun === true
  const result = backend.store.importData(payload, { dryRun })
  if (!dryRun) backend.index.rebuild(backend.store.listAll())
  return result
}

/** Write a timestamped backup next to the authority and return its path. */
export async function createBackup(backend, input) {
  const format = input?.format ?? 'compatible'
  if (!isBackupFormat(format)) throw new PanelInputError('请选择快速备份或兼容备份。')
  return { path: await backend.store.backup(format) }
}

/** Restore a tombstoned record to active. */
export function restoreMemory(backend, raw) {
  const target = normalizeTarget(raw)
  const current = backend.store.find(target.id, target.scopes)
  if (current === undefined) throw new PanelInputError('memory not found in the requested scope')
  if (current.status !== 'deleted') throw new PanelInputError('only deleted memories can be restored')
  const updated = backend.store.update(target.id, { status: 'active' }, target.scopes, { restore: true, requireDeleted: true, expectedRevision: raw.expectedRevision })
  if (!updated && raw.expectedRevision != null) throw new PanelInputError('这条记忆已修改，请刷新后再确认。')
  if (!updated) throw new PanelInputError('only deleted memories can be restored')
  backend.index.upsert(updated)
  return { record: projectRecord(updated) }
}

/** Restore one historical revision as a new active revision. */
export function restoreRevision(backend, raw) {
  const target = normalizeTarget(raw)
  const input = asObject(raw)
  const revision = optionalInteger(input.revision, 'revision', 1, 1, 1_000_000)
  const current = backend.store.find(target.id, target.scopes)
  if (current === undefined) throw new PanelInputError('memory not found in the requested scope')
  const candidate = backend.store.history(target.id, target.scopes).find((record) => record.revision === revision)
  if (candidate === undefined) throw new PanelInputError('revision not found')
  const updated = backend.store.update(target.id, {
    content: candidate.content,
    topic: candidate.topic ?? null,
    tags: Array.isArray(candidate.tags) ? candidate.tags : [],
    importance: candidate.importance ?? 0.5,
    pinned: candidate.pinned === true,
    status: 'active',
  }, target.scopes, { restore: true, expectedRevision: input.expectedRevision })
  if (!updated && input.expectedRevision != null) throw new PanelInputError('这条记忆已修改，请刷新后再确认。')
  if (!updated) throw new PanelInputError('memory not found in the requested scope')
  backend.index.upsert(updated)
  return { record: projectRecord(updated) }
}

/** Physically delete every revision; only tombstones are purgeable. */
export function purgeMemory(backend, raw) {
  const target = normalizeTarget(raw)
  const current = backend.store.find(target.id, target.scopes)
  if (current === undefined) throw new PanelInputError('memory not found in the requested scope')
  if (current.status !== 'deleted') throw new PanelInputError('only deleted memories can be purged')
  const purged = backend.store.purge(target.id, target.scopes, { requireDeleted: true, expectedRevision: raw.expectedRevision })
  if (!purged) throw new PanelInputError('memory could not be purged')
  backend.index.remove(target.id)
  return { purged: true, id: target.id }
}

/** Revision history for one record, newest first. */
export function memoryHistory(backend, raw) {
  const target = normalizeTarget(raw)
  const current = backend.store.find(target.id, target.scopes)
  if (current === undefined) throw new PanelInputError('memory not found in the requested scope')
  const revisions = backend.store.history(target.id, target.scopes).map((record) => ({
    revision: record.revision,
    status: record.status,
    content: record.content,
    topic: record.topic ?? null,
    tags: Array.isArray(record.tags) ? record.tags : [],
    importance: record.importance ?? null,
    confidence: record.confidence ?? null,
    pinned: record.pinned === true,
    updatedAt: record.updatedAt ?? record.observedAt ?? null,
  }))
  return { id: target.id, scope: target.scope, projectKey: target.projectKey, revisions }
}

/** Archive, delete, restore or tag many records; atomic rolls back on any failure. */
export function bulkAction(backend, raw) {
  const input = asObject(raw)
  const action = input.action
  if (!['archive', 'delete', 'restore', 'tag'].includes(action)) {
    throw new PanelInputError('action must be one of archive, delete, restore, tag')
  }
  if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > 200) {
    throw new PanelInputError('ids must contain 1..200 record ids')
  }
  let tags = null
  if (action === 'tag') {
    if (!Array.isArray(input.tags) || input.tags.length === 0 || input.tags.length > 10) {
      throw new PanelInputError('tags must contain 1..10 tag names')
    }
    tags = input.tags.map((tag) => {
      if (typeof tag !== 'string' || tag.trim() === '' || tag.trim().length > 24) {
        throw new PanelInputError('each tag must be a non-empty string of at most 24 characters')
      }
      return tag.trim()
    })
  }
  const atomic = input.atomic !== false
  const { scope, projectKey } = normalizeScope(input)
  if (scope === 'project' && projectKey === null) throw new PanelInputError('project key is required for a project-scoped bulk action')
  const scopes = [{ scope, projectKey }]
  const updated = []
  const failed = []
  const ids = new Set()
  const patch = current => {
    if (input.expectedRevisions != null && input.expectedRevisions[current.id] !== current.revision) {
      throw new PanelInputError('所选记忆已修改，请刷新后再确认。')
    }
    if (action === 'archive') return { status: 'archived' }
    if (action === 'delete') return { status: 'deleted' }
    if (action === 'tag') return { tags: [...new Set([...(current.tags ?? []), ...tags])] }
    if (current.status !== 'deleted') throw new Error('only deleted memories can be restored')
    return { status: 'active' }
  }
  const reflect = record => {
    if (record.status === 'deleted') backend.index.remove(record.id)
    else backend.index.upsert(record)
    updated.push(record.id)
  }
  for (const rawId of input.ids) {
    if (typeof rawId !== 'string' || rawId.trim() === '') {
      failed.push({ id: String(rawId), reason: 'id must be a non-empty string' })
      if (atomic) break
      continue
    }
    ids.add(rawId.trim())
  }
  let rolledBack = false
  let rollbackFailed = []
  if (atomic) {
    if (!failed.length) {
      try {
        const result = backend.store.updateBatch([...ids], scope, projectKey, patch, { restore: action === 'restore' })
        for (const record of result.records) reflect(record)
        if (result.revocationError) failed.push({ id: [...ids][0], reason: result.revocationError.message })
      } catch (error) {
        failed.push({ id: error.memoryId ?? [...ids][0], reason: error.message })
        if (error.rollbackFailed || error.committed) rollbackFailed = [...ids]
      }
    }
    rolledBack = failed.length > 0 && updated.length === 0 && rollbackFailed.length === 0
  } else {
    for (const id of ids) {
      try {
        const record = backend.store.update(id, patch, scopes, { restore: action === 'restore' })
        if (!record) throw new Error('memory missing or deleted in the requested scope')
        reflect(record)
      } catch (error) {
        failed.push({ id, reason: error.message })
      }
    }
  }
  return { action, updated, failed, rolledBack, rollbackFailed, updatedCount: updated.length, failedCount: failed.length }
}

/** Suggest topic names that differ only slightly (bigram similarity or containment). */
export function topicSuggestions(backend, raw) {
  const input = asObject(raw)
  const { scope, projectKey } = normalizeScope(input)
  if (scope === 'project' && projectKey === null) throw new PanelInputError('project key is required for a project-scoped topic query')
  const records = backend.store.list(scope, scope === 'project' ? projectKey : null)
  const counts = new Map()
  for (const record of records) {
    const topic = typeof record.topic === 'string' && record.topic.trim() !== '' ? record.topic.trim() : null
    if (topic !== null) counts.set(topic, (counts.get(topic) ?? 0) + 1)
  }
  const topics = [...counts.keys()].sort()
  const suggestions = []
  for (let i = 0; i < topics.length; i += 1) {
    for (let j = i + 1; j < topics.length; j += 1) {
      const left = topics[i]
      const right = topics[j]
      const a = new Set(tokenize(left).filter((token) => token.length >= 2))
      const b = new Set(tokenize(right).filter((token) => token.length >= 2))
      let shared = 0
      for (const token of a) if (b.has(token)) shared += 1
      const union = a.size + b.size - shared
      const similarity = union === 0 ? 0 : shared / union
      const contained = left.includes(right) || right.includes(left)
      if (similarity >= 0.5 || contained) {
        suggestions.push({
          from: left,
          to: right,
          fromCount: counts.get(left),
          toCount: counts.get(right),
          similarity: Math.round(similarity * 100) / 100,
        })
      }
    }
  }
  suggestions.sort((left, right) => right.similarity - left.similarity)
  return { scope, projectKey: scope === 'project' ? projectKey : null, suggestions: suggestions.slice(0, 20), topicCount: counts.size }
}

/** Merge one topic into another for every record in the scope. */
export function mergeTopics(backend, raw) {
  const input = asObject(raw)
  const { scope, projectKey } = normalizeScope(input)
  if (scope === 'project' && projectKey === null) throw new PanelInputError('project key is required for a project-scoped topic merge')
  const from = optionalText(input.from, 'from', 48)
  const to = optionalText(input.to, 'to', 48)
  if (from === undefined || to === undefined || from === to) throw new PanelInputError('from and to must be different topic names')
  const records = backend.store.list(scope, scope === 'project' ? projectKey : null)
  let merged = 0
  for (const record of records) {
    if (record.topic !== from) continue
    const updated = backend.store.update(record.id, { topic: to }, [{ scope, projectKey: scope === 'project' ? projectKey : null }])
    if (updated !== undefined) {
      backend.index.upsert(updated)
      merged += 1
    }
  }
  return { from, to, merged }
}

/** Resolve Obsidian path settings from the request or the live config. */
function obsidianTargetFrom(backend, input) {
  const vaultPath = optionalText(input.vaultPath, 'vaultPath', 1024) ?? backend.config?.obsidian?.vaultPath ?? null
  if (vaultPath === null) throw new PanelInputError('Obsidian vault path is not configured')
  const folder = optionalText(input.folder, 'folder', 64) ?? backend.config?.obsidian?.folder ?? 'DSH Memory'
  return { vaultPath, folder }
}

/** Export memories to the Obsidian vault as one Markdown file each. */
export function obsidianExport(backend, raw) {
  if (backend.config?.obsidian?.autoSync && backend.syncService) return backend.syncService.run().then(r => ({ ...r, written:r.exported, updated:r.imported, imported:0, skipped:0, preview:[] }))
  const input = asObject(raw)
  const { vaultPath, folder } = obsidianTargetFrom(backend, input)
  let summary
  try {
    summary = exportToObsidian({ store: backend.store, vaultPath, folder })
  } catch (error) {
    throw new PanelInputError(error instanceof Error ? error.message : String(error))
  }
  try {
    writeSyncSummary(backend.root, { direction: 'export', ...summary })
  } catch {
    // The sync summary is advisory.
  }
  return summary
}

/** Import Markdown notes back into memory (dryRun previews without writing). */
export function obsidianImport(backend, raw) {
  if (backend.config?.obsidian?.autoSync && backend.syncService) return backend.syncService.run().then(r => ({ ...r, written:r.exported, updated:r.imported, imported:0, skipped:0, preview:[] }))
  const input = asObject(raw)
  const { vaultPath, folder } = obsidianTargetFrom(backend, input)
  let summary
  try {
    summary = importFromObsidian({
      store: backend.store,
      index: backend.index,
      vaultPath,
      folder,
      dryRun: input.dryRun === true,
    })
  } catch (error) {
    throw new PanelInputError(error instanceof Error ? error.message : String(error))
  }
  if (input.dryRun !== true) {
    try {
      writeSyncSummary(backend.root, { direction: 'import', ...summary })
    } catch {
      // The sync summary is advisory.
    }
  }
  return summary
}

/** Current Obsidian configuration + last sync summary. */
export function obsidianStatus(backend) {
  return {
    vaultPath: backend.config?.obsidian?.vaultPath ?? null,
    folder: backend.config?.obsidian?.folder ?? 'DSH Memory',
    lastSync: backend.root ? readSyncSummary(backend.root) : null,
    automatic: backend.syncService?.status() ?? null,
  }
}

export function syncObsidian(backend, raw) {
  if (!backend.syncService) throw new PanelInputError('自动同步服务不可用')
  const input = asObject(raw)
  if (input.organizeSourceNotes === true) {
    return backend.syncService.run({ fullScan: true, manual: true, organizeSourceNotes: true })
  }
  return backend.syncService.run(input.fullScan === true ? { fullScan: true, manual: true } : null)
}

export async function semanticModel(backend, raw) {
  const input = asObject(raw), action = input.action ?? 'status'
  const valid = ['status', 'prepare', 'retry', 'cancel', 'import']
  if (!valid.includes(action)) throw new PanelInputError('无效的本地语义模型操作')
  if (action === 'status') return backend.getSemanticStatus?.() ?? { state: 'unavailable' }
  if (action === 'import' && (typeof input.sourceDir !== 'string' || input.sourceDir.trim() === '' || input.sourceDir.length > 4096)) {
    throw new PanelInputError('请输入模型文件夹路径')
  }
  if (typeof backend.prepareSemantic !== 'function') throw new PanelInputError('本地语义模型不可用')
  try {
    return await backend.prepareSemantic({ action, ...(action === 'import' ? { sourceDir: input.sourceDir.trim() } : {}) })
  } catch (error) {
    if (error?.name === 'AbortError') throw new PanelInputError('模型准备已取消')
    throw new PanelInputError('本地语义模型准备失败；请检查网络或离线模型文件后重试')
  }
}

export function resolveObsidianConflict(backend, raw) {
  if (!backend.syncService) throw new PanelInputError('自动同步服务不可用')
  return backend.syncService.resolve(asObject(raw))
}

/** Topic-oriented graph for the panel's knowledge map. */
export function knowledgeGraph(backend, raw) {
  const input = asObject(raw)
  let records
  let project = null
  if (input.scope === 'all') {
    records = backend.store.listAll()
  } else {
    const { scope, projectKey } = normalizeScope(input)
    project = scope === 'project' ? (projectKey ?? currentProjectKey(backend.store)) : null
    records = scope === 'global'
      ? backend.store.list('global', null)
      : project === null ? [] : backend.store.list('project', project)
  }
  const limit = Number.isInteger(input.limit) ? Math.min(1000, Math.max(10, input.limit)) : 400
  const check = knowledgeAuthority(backend.store)
  const permits = note => check(note).allowed
  const localNotes = backend.root === null ? [] : listKnowledgeNotes(backend.root, { permits })
  const localFiles = new Set(localNotes.map((note) => note.file))
  const vaultPath = backend.config?.obsidian?.vaultPath ?? null
  const folder = backend.config?.obsidian?.folder ?? 'DSH Memory'
  const vaultNotes = vaultPath === null
    ? []
    : listVaultKnowledgeNotes(vaultPath, folder, permits, { root: backend.root, authority: check }).filter((note) => !localFiles.has(note.file))
  const notes = [
    ...localNotes.map((note) => ({ ...note, source: 'knowledge' })),
    ...vaultNotes,
  ]
  const profile = input.scope === 'all' && typeof backend.getProfile === 'function'
    ? backend.getProfile(12, Date.now())
    : deriveProfile(records, { limit: 12 })
  const scopedNotes = input.scope === 'all' ? notes : notes.filter(note =>
    project !== null ? note.scope === 'project' && note.projectKey === project
      : input.scope === 'global' && note.scope !== 'project')
  return buildKnowledgeGraph(records, { maxNodes: limit, notes: scopedNotes, traits: profile.traits, query: input.query, topic: input.topic, offset: input.offset, focus: input.focus })
}

/** Promote one memory into a long-term Markdown knowledge note. */
export function knowledgePromote(backend, raw) {
  const target = normalizeTarget(raw)
  if (backend.root === null) throw new PanelInputError('memory root is unavailable')
  try {
    return withKnowledgeWriter(backend.store, check => {
      const scope = target.scopes[0]
      const { allowed, parent } = check({ memoryId: target.id, memoryScope: scope.scope,
        memoryProjectKey: scope.projectKey ?? null, scope: scope.scope, projectKey: scope.projectKey ?? null })
      if (!allowed) throw new Error('关联记忆已撤权或无法核实，不能生成笔记。')
      const path = promoteMemoryToKnowledge(backend.root, parent)
      return { ok: true, path, id: parent.id }
    })
  } catch (error) {
    throw new PanelInputError(error instanceof Error ? error.message : String(error))
  }
}

/** Read one knowledge note for the editor. */
export function knowledgeNote(backend, raw) {
  if (backend.root === null) throw new PanelInputError('memory root is unavailable')
  const input = asObject(raw)
  const file = typeof input.file === 'string' ? input.file : ''
  try {
    const check = knowledgeAuthority(backend.store)
    return readKnowledgeNote(backend.root, file, note => check(note).allowed)
  } catch (error) {
    throw new PanelInputError(error instanceof Error ? error.message : String(error))
  }
}

/** Save one knowledge note; a stale mtime returns `{ saved: false, reason: 'conflict' }`. */
export function knowledgeSave(backend, raw) {
  if (backend.root === null) throw new PanelInputError('memory root is unavailable')
  const input = asObject(raw)
  try {
    return withKnowledgeWriter(backend.store, check => saveKnowledgeNote(backend.root, input, check))
  } catch (error) {
    if (error instanceof PanelInputError) throw error
    throw new PanelInputError(error instanceof Error ? error.message : String(error))
  }
}

/** Sync knowledge notes to/from the Obsidian vault. */
export function knowledgeSync(backend, raw) {
  if (backend.config?.obsidian?.autoSync && backend.syncService) return backend.syncService.run().then(r => ({ direction: 'sync', ...r, written:r.exported, skipped:0, conflicts:r.conflicts.length }))
  if (backend.root === null) throw new PanelInputError('memory root is unavailable')
  const input = asObject(raw)
  const direction = input.direction === 'import' ? 'import' : input.direction === 'export' ? 'export' : null
  if (direction === null) throw new PanelInputError('direction must be export or import')
  const { vaultPath, folder } = obsidianTargetFrom(backend, input)
  try {
    const summary = direction === 'export'
      ? exportKnowledgeToVault({ root: backend.root, store: backend.store, vaultPath, folder })
      : importKnowledgeFromVault({ root: backend.root, store: backend.store, vaultPath, folder })
    return { direction, ...summary }
  } catch (error) {
    throw new PanelInputError(error instanceof Error ? error.message : String(error))
  }
}

/** List promoted long-term knowledge notes for the knowledge base tab. */
export function knowledgeList(backend) {
  const check = knowledgeAuthority(backend.store)
  const notes = backend.root === null ? [] : listKnowledgeNotes(backend.root, { permits: note => check(note).allowed })
  return {
    notes: notes.map((note) => ({
      file: note.file,
      memoryId: note.memoryId,
      topic: note.topic,
      tags: note.tags,
      title: note.title,
      scope: note.scope,
      projectKey: note.projectKey,
    })),
    total: notes.length,
    vaultPath: backend.config?.obsidian?.vaultPath ?? null,
    folder: backend.config?.obsidian?.folder ?? 'DSH Memory',
  }
}

function normalizePatch(raw) {
  const patch = asObject(raw)
  const fields = Object.keys(patch)
  if (fields.length === 0) throw new PanelInputError('patch must change at least one field')
  const unknown = fields.filter((field) => !PANEL_PATCH_FIELDS.includes(field))
  if (unknown.length > 0) throw new PanelInputError(`patch has unsupported field(s): ${unknown.join(', ')}`)
  const out = {}
  if (patch.content !== undefined) {
    if (typeof patch.content !== 'string') throw new PanelInputError('content must be a string')
    out.content = patch.content
  }
  if (patch.topic !== undefined) {
    if (patch.topic !== null && typeof patch.topic !== 'string') throw new PanelInputError('topic must be a string or null')
    out.topic = patch.topic
  }
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags) || patch.tags.some((tag) => typeof tag !== 'string')) {
      throw new PanelInputError('tags must be an array of strings')
    }
    out.tags = patch.tags
  }
  if (patch.status !== undefined) {
    if (!PANEL_PATCH_STATUSES.includes(patch.status)) {
      throw new PanelInputError(`status must be one of ${PANEL_PATCH_STATUSES.join(', ')}`)
    }
    out.status = patch.status
  }
  if (patch.importance !== undefined) {
    if (typeof patch.importance !== 'number' || !Number.isFinite(patch.importance)) {
      throw new PanelInputError('importance must be a number')
    }
    out.importance = Math.min(1, Math.max(0, patch.importance))
  }
  if (patch.pinned !== undefined) {
    if (typeof patch.pinned !== 'boolean') throw new PanelInputError('pinned must be a boolean')
    out.pinned = patch.pinned
  }
  return out
}

function normalizeTarget(raw) {
  const input = asObject(raw)
  const id = input.id
  if (typeof id !== 'string' || id.trim() === '') throw new PanelInputError('id must be a non-empty string')
  const { scope, projectKey } = normalizeScope(input)
  if (scope === 'project' && projectKey === null) throw new PanelInputError('project key is required for a project-scoped record')
  return { id: id.trim(), scope, projectKey, scopes: [{ scope, projectKey }] }
}

/**
 * Append a new revision and keep the shared index in step with the pipeline.
 * @param {{ store: object, index: object }} backend
 * @param {unknown} raw
 */
export function applyUpdate(backend, raw) {
  const input = asObject(raw)
  const target = normalizeTarget(input)
  const patch = normalizePatch(input.patch)
  let updated
  try {
    updated = backend.store.update(target.id, current => {
      if (input.expectedRevision != null && input.expectedRevision !== current.revision) {
        throw new PanelInputError('这条记忆已修改，请刷新后再确认。')
      }
      const next = { ...patch }
      let importance = current.importance ?? 0.5
      if (patch.status === 'active' && current.status === 'candidate') {
        next.confidence = Math.min(1, (current.confidence ?? 0.5) + 0.1)
        importance = Math.min(1, importance + 0.05)
      }
      if (patch.content !== undefined && patch.content !== current.content) importance = Math.min(1, importance + 0.05)
      if (patch.pinned === true) importance = Math.max(importance, 0.9)
      if (importance !== (current.importance ?? 0.5)) next.importance = importance
      return next
    }, target.scopes)
  } catch (error) {
    throw new PanelInputError(error instanceof Error ? error.message : String(error))
  }
  if (updated === undefined) throw new PanelInputError('memory not found in the requested scope')
  backend.index.upsert(updated)
  return { record: projectRecord(updated) }
}

/**
 * Soft-delete one record: the JSONL keeps a tombstone, the index drops it.
 * @param {{ store: object, index: object }} backend
 * @param {unknown} raw
 */
export function applyRemove(backend, raw) {
  const target = normalizeTarget(asObject(raw))
  if (target.id.startsWith('source:')) {
    const scope = target.scopes[0]
    const removed = scope.scope === 'project' && forgetSourcePassage(backend.root ?? backend.store.root,
      target.id, scope.projectKey, backend.store, backend.index)
    if (!removed) throw new PanelInputError('原文不存在、已遗忘或不属于此项目')
    return removed
  }
  const current = backend.store.find(target.id, target.scopes)
  if (current === undefined) throw new PanelInputError('memory not found in the requested scope')
  const removed = backend.store.remove(target.id, target.scopes, raw.expectedRevision)
  if (!removed && raw.expectedRevision != null) throw new PanelInputError('这条记忆已修改，请刷新后再确认。')
  if (removed === undefined) throw new PanelInputError('memory not found in the requested scope')
  backend.index.remove(target.id)
  return { id: target.id, status: removed.status, revision: removed.revision }
}

/**
 * Rebuild the in-memory index from the JSONL authority.
 * @param {{ store: object, index: object }} backend
 */
export function rebuildMemoryIndex(backend) {
  backend.index.rebuild(backend.store.listAll())
  return { indexed: backend.index.size }
}
