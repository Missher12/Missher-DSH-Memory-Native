/** Disposable startup cache for the JSONL authority and its search/profile views. */
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writevSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { deserialize, serialize } from 'node:v8'
import { crc32 } from 'node:zlib'
import { packCacheParts, unpackCache } from './cache-binary.js'
import { capturePrefixes, planCacheAppends, replayCacheAppends } from './cache-replay.js'
import { newestRows } from './lexical-rebuild.js'
import { CACHE_FILE, hotRecord, packRecords, packRecordChunks, unpackRecords } from './cache-records.js'
import { advanceProfileView, prepareProfileView, profileViewResult } from './profile.js'
import { MemoryIndex } from './search.js'
import { fileStamp, MemoryStore, PURGED_IDS_FILE } from './store.js'
import { isValidProjectKey } from './paths.js'
import { readAuthorityIntent } from './authority-intent.js'
import { acquireFileLock, writeAll } from './persistence.js'

const CACHE_VERSION = 2
const CACHE_FORMAT = 13
const MAX_HEADER_BYTES = 2 * 1024 * 1024

function authorityStamp(store) {
  const root = store.root
  return [['global', fileStamp(join(root, 'global', 'memories.jsonl'))], ['intent', readAuthorityIntent(root)?.id ?? null],
    ...store.listProjects().map((key) => [`project:${key}`, fileStamp(join(root, 'projects', key, 'memories.jsonl'))]),
    ['purged', fileStamp(join(root, PURGED_IDS_FILE))]]
}

function selectedAuthorityStamp(store, projectKey) {
  const root = store.root
  return [['global', fileStamp(join(root, 'global', 'memories.jsonl'))], ['intent', readAuthorityIntent(root)?.id ?? null],
    [`project:${projectKey}`, fileStamp(join(root, 'projects', projectKey, 'memories.jsonl'))],
    ['purged', fileStamp(join(root, PURGED_IDS_FILE))]]
}

function same(left, right) { return JSON.stringify(left) === JSON.stringify(right) }

function graphView(records, metrics) {
  return { total: records.length, records: newestRows(records.slice(), row => hotRecord(row).updatedAt ?? 0, metrics, 1000) }
}

function encodeCache(store, index, graph, profile, stamp) {
  const scopes = store.snapshot(), prefixes = capturePrefixes(store.root, stamp, scopes)
  const packed = packRecords(scopes, index.cacheSnapshot(), graph)
  return encodeParts(packed, prefixes, profile, stamp)
}

function encodeParts(packed, prefixes, profile, stamp) {
  const packedProfile = profile.bytes ? profile : { bytes: serialize(profile), nextFutureAt: profile.nextFutureAt }
  const parts = packCacheParts({ ...packed, profile: packedProfile })
  const checksum = parts.reduce((value, part) => crc32(part, value), 0)
  const header = Buffer.from(JSON.stringify({ version: CACHE_VERSION, format: CACHE_FORMAT, v8: process.versions.v8, stamp,
    prefixes, checksum }))
  if (header.length > MAX_HEADER_BYTES) throw new Error('startup cache header too large')
  const size = Buffer.allocUnsafe(4)
  size.writeUInt32BE(header.length)
  const padding = Buffer.alloc((8 - (4 + header.length) % 8) % 8)
  return { parts: [size, header, padding, ...parts], prefixes, profile: packedProfile }
}

// Never terminate a worker while it owns an authority lock. It may be
// interrupted during preparation, and cooperatively cancelled during publish.
const PREPARING = 0, PUBLISHING = 1, CANCELLED = 2

/** The worker may publish only the disposable cache. Do not open, migrate,
 * quarantine or recover the authority from this thread. */
export function buildBackgroundCache({ root, stamp, now, previous, phase }) {
  const store = new MemoryStore({ root, clock: () => now, rejectCorrupt: true })
  const current = () => Atomics.load(phase, 0) !== CANCELLED && same(stamp, authorityStamp(store))
  if (new Map(stamp).get('intent') !== null || !current()) return
  const records = store.listAll()
  if (!current()) return
  const index = new MemoryIndex({ accelerateRebuild:true }).rebuild(records)
  const graph = graphView(records, { rustSorts:0, fallbacks:0 })
  if (!current()) return
  const { parts, prefixes, profile } = encodeCache(store, index, graph, prepareProfileView(records, now), stamp)
  if (!prefixes || !current() || Atomics.compareExchange(phase, 0, PREPARING, PUBLISHING) !== PREPARING) return
  const checkpoint = publishCache(store, { parts, prefixes }, stamp, previous, phase)
  if (!checkpoint) return
  return { checkpoint, profile, total: graph.total, refs: graph.records.map(r =>
    [r.scope === 'global' ? 'global' : 'project:' + r.projectKey, r.id, r.revision]) }
}

function publishCache(store, { parts, prefixes }, stamp, previous, phase) {
  const cacheFile = join(store.root, CACHE_FILE)
  const current = () => (!phase || Atomics.load(phase, 0) !== CANCELLED) &&
    same(stamp, authorityStamp(store)) && (previous === undefined || previous === fileStamp(cacheFile))
  // A disposable cache should not wait on a busy authority writer.
  const release = acquireFileLock(join(store.root, '.write.lock'), 0)
  let temp
  try {
    if (!current()) return
    temp = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`
    writeCache(temp, parts)
    if (!current()) return
    renameSync(temp, cacheFile)
    temp = null
    return { stamp, prefixes, cacheStamp: fileStamp(cacheFile) }
  } finally {
    if (temp) try { unlinkSync(temp) } catch {}
    release()
  }
}

function writeCache(file, parts) {
  const fd = openSync(file, 'wx', 0o600)
  try {
    let written = writevSync(fd, parts)
    if (!Number.isSafeInteger(written) || written <= 0) throw new Error('cache write made no progress')
    // A filesystem can accept only the first part of a vectored write.
    for (const part of parts) {
      if (written < part.length) writeAll(fd, part.subarray(written))
      written = Math.max(0, written - part.length)
    }
  } finally {
    closeSync(fd)
  }
}

/** Open fully searchable data; cache failures always fall back to the authority. */
export function openMemoryRuntime({ root, backgroundStartup = false, clock = () => Date.now(), onRecallRevoke = null, onRecovery = () => {} }) {
  const started = performance.now()
  const store = new MemoryStore({ root, clock, onRecallRevoke }).open()
  const index = new MemoryIndex({ accelerateRebuild: true, beforeSearch: ensureIndexSize })
  const cacheFile = join(root, CACHE_FILE)
  const metrics = { rustSorts:0, fallbacks:0, cacheHit: false, loadMs: 0, indexMs: 0, indexBackend: null, profileMs: 0, cacheWriteMs: 0,
    replayedRevisions: 0, replayedBytes: 0, backgroundBuilds: 0, backgroundWrites: 0, backgroundDiscards: 0 }
  let stamp = authorityStamp(store), profile, graph, profileDirty = false, graphDirty = false, timer = null, profileTimer = null
  let checkpoint = null, hadCache = false

  function indexRevision(record) {
    if (record?.status === 'deleted') index.remove(record.id)
    else if (record) index.revise(record)
  }

  const loadCache = () => {
    try {
      const cacheStamp = fileStamp(cacheFile)
      if (cacheStamp === null) return false
      hadCache = true
      const bytes = readFileSync(cacheFile)
      const headerLength = bytes.readUInt32BE(0)
      if (headerLength < 2 || headerLength > MAX_HEADER_BYTES || headerLength + 4 >= bytes.length) return false
      const header = JSON.parse(bytes.subarray(4, 4 + headerLength).toString('utf8'))
      if (header.version !== CACHE_VERSION || header.format !== CACHE_FORMAT || header.v8 !== process.versions.v8) return false
      const exact = same(header.stamp, stamp)
      const appends = exact ? null : planCacheAppends(header, stamp)
      if (!exact && !appends) return false
      const body = bytes.subarray(Math.ceil((4 + headerLength) / 8) * 8)
      if (crc32(body) !== header.checksum) return false
      const data = unpackCache(body)
      if (!Buffer.isBuffer(data?.profile?.bytes) || typeof data.profile.nextFutureAt !== 'number' ||
          !data.graph || typeof data.graph.total !== 'number') return false
      const restored = unpackRecords(data)
      const replay = appends ? replayCacheAppends(root, appends, restored.scopes) : null
      if (!same(stamp, authorityStamp(store)) || cacheStamp !== fileStamp(cacheFile)) return false
      store.restore(restored.scopes)
      index.restore(restored.index)
      profile = data.profile
      graph = restored.graph
      if (replay) {
        for (const { record } of replay.changes) indexRevision(record)
        graphDirty = replay.changes.length > 0
        profileDirty = replay.changes.some(({ record, previous }) => record.kind === 'preference' || previous?.kind === 'preference')
        metrics.replayedRevisions = replay.revisions
        metrics.replayedBytes = appends.bytes
      }
      checkpoint = { stamp: header.stamp, prefixes: header.prefixes, cacheStamp }
      return true
    } catch {
      store.reset()
      return false
    }
  }

  const rebuild = (keep = null) => {
    store.reset(keep)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = authorityStamp(store)
      const startLoad = performance.now()
      const records = store.listAll()
      metrics.loadMs = performance.now() - startLoad
      const startIndex = performance.now()
      index.rebuild(records)
      metrics.indexMs = performance.now() - startIndex
      metrics.indexBackend = index.rebuildBackend
      const startProfile = performance.now()
      profile = prepareProfileView(records, clock())
      graph = graphView(records, metrics)
      profileDirty = false
      graphDirty = false
      metrics.profileMs = performance.now() - startProfile
      const after = authorityStamp(store)
      if (same(before, after)) { stamp = after; return }
      store.reset()
    }
    throw new Error('memory authority changed repeatedly during startup')
  }

  const saveCache = () => {
    const start = performance.now()
    try {
      if (profileDirty || graphDirty || new Map(stamp).get('intent') !== null || !same(stamp, authorityStamp(store))) return false
      const saved = publishCache(store, encodeCache(store, index, graph, profile, stamp), stamp)
      if (saved) checkpoint = saved
      return !!saved
    } catch {
      return false
    } finally {
      metrics.cacheWriteMs = performance.now() - start
    }
  }

  let cacheJob = null, reschedule = false
  function refreshLargeCache() {
    if (cacheJob) { reschedule = true; return }
    const base = stamp, previous = fileStamp(cacheFile), start = performance.now()
    const phase = new Int32Array(new SharedArrayBuffer(4))
    const worker = new Worker(new URL('./cache-worker.js', import.meta.url), {
      workerData: { root, stamp:base, now:clock(), previous, phase }, execArgv: [],
    })
    let published = false
    cacheJob = { worker, phase }
    metrics.backgroundBuilds++
    worker.once('message', ({ checkpoint: saved, profile: prepared, refs, total }) => {
      if (disposed || base !== stamp) return
      try {
        if (fileStamp(cacheFile) !== saved.cacheStamp || !same(base, authorityStamp(store))) return
      } catch { return }
      published = true
      checkpoint = saved
      metrics.backgroundWrites++
      metrics.cacheWriteMs = performance.now() - start
      if (profileDirty) {
        profile = prepared
        profileDirty = false
        armProfile()
      }
      if (graphDirty) {
        // Preserve identity with the live store instead of cloning records.
        const scopes = store.snapshot()
        const records = refs.map(([scope, id]) => scopes.get(scope)?.records.get(id))
        if (records.every((record, i) => record && hotRecord(record).revision === refs[i][2])) {
          graph = { total, records }
          graphDirty = false
        }
      }
    })
    worker.once('error', () => { /* Cache remains optional. Exit releases the slot. */ })
    worker.once('exit', () => {
      if (!published) metrics.backgroundDiscards++
      cacheJob = null
      if (reschedule && !disposed && timer === null) scheduleCache()
      reschedule = false
    })
  }

  // The cold host already owns the current records and a packed Rust
  // index. Avoid a second full read and rebuild in a separate V8 heap.
  async function firstCheckpoint() {
    const base = stamp, start = performance.now()
    const current = () => !disposed && base === stamp && !graphDirty && !profileDirty && !timer
    let published = false
    metrics.backgroundBuilds++
    try {
      const scopes = store.snapshot()
      const parts = packRecordChunks(scopes, index.cacheSnapshot(), graph)
      let result = parts.next()
      while (!result.done) {
        await yieldToHost()
        if (!current()) return
        result = parts.next()
      }
      await yieldToHost()
      if (!current() || fileStamp(cacheFile) !== null) return
      const prefixes = capturePrefixes(root, base, scopes)
      if (!prefixes) {
        if (current() && !same(base, authorityStamp(store))) scheduleCache()
        return
      }
      await yieldToHost()
      if (!current()) return
      const encoded = encodeParts(result.value, prefixes, profile, base)
      await yieldToHost()
      if (!current()) return
      const saved = publishCache(store, encoded, base, null)
      if (!saved) return
      checkpoint = saved
      metrics.backgroundWrites++
      metrics.cacheWriteMs = performance.now() - start
      published = true
    } catch {
      // The JSONL is still authoritative. Normal writes will retry caching.
    } finally {
      if (!published) metrics.backgroundDiscards++
    }
  }

  const largeCache = () => index.size >= 8192 ||
    store.stats().some(scope => scope.records >= 8192 || scope.bytes >= 8 * 1024 * 1024)

  // A cold desktop can yield while encoding its first checkpoint. Keep the
  // worker threshold for later refreshes and the synchronous one-shot API.
  const deferFirst = () => backgroundStartup && !hadCache && !checkpoint &&
    metrics.backgroundBuilds === 0 && (index.size >= 1024 || largeCache()) &&
    index.rebuildBackend === 'rust-wasm'

  const scheduleCache = () => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      try {
        synchronize()
        // synchronize() may have scheduled the same refresh after a rebuild.
        if (timer !== null) { clearTimeout(timer); timer = null }
        if (checkpoint?.cacheStamp && checkpoint.cacheStamp === fileStamp(cacheFile) &&
            planCacheAppends(checkpoint, stamp, store.snapshot())) return
        if (!graphDirty && !profileDirty && deferFirst()) {
          void firstCheckpoint()
          return
        }
        if (largeCache()) {
          refreshLargeCache()
          return
        }
        if (profileDirty || graphDirty) {
          const records = store.listAll()
          if (profileDirty) rebuildProfile(records)
          currentGraph(records)
        }
        saveCache()
      } catch {
        // A later access/restart will retry from the authority.
      }
    }, 250)
    timer.unref?.()
  }

  function currentGraph(records) {
    if (graphDirty) {
      graph = graphView(records ?? store.listAll(), metrics)
      graphDirty = false
    }
    return graph
  }

  function rebuildProfile(records) {
    profile = prepareProfileView(records, clock())
    profileDirty = false
    armProfile()
  }

  function currentProfile() {
    if (profileDirty) rebuildProfile(store.listAll())
    if (profile.bytes) {
      try {
        const view = deserialize(profile.bytes)
        if (!Array.isArray(view.dated) || !Array.isArray(view.undated) || !Array.isArray(view.future) ||
            !(view.best instanceof Int32Array)) throw new Error('invalid cached profile')
        profile = view
      } catch {
        rebuildProfile(store.listAll())
        scheduleCache()
      }
    }
    return profile
  }

  const armProfile = () => {
    if (profileTimer !== null) clearTimeout(profileTimer)
    if (!Number.isFinite(profile.nextFutureAt)) return
    const delay = Math.max(1, Math.min(profile.nextFutureAt - clock(), 2_147_483_647))
    profileTimer = setTimeout(() => {
      profile = advanceProfileView(currentProfile(), clock())
      armProfile()
      scheduleCache()
    }, delay)
    profileTimer.unref?.()
  }

  const synchronize = (projectKey = null) => {
    if (projectKey !== null && projectKey !== undefined) {
      if (!isValidProjectKey(projectKey)) throw new TypeError('project key is invalid')
      const known = new Map(stamp)
      const current = selectedAuthorityStamp(store, projectKey)
      if (current.every(([key, value]) => known.get(key) === value)) return false
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = selectedAuthorityStamp(store, projectKey)
        store.refreshScope('global', null)
        store.refreshScope('project', projectKey)
        const after = selectedAuthorityStamp(store, projectKey)
        if (!same(before, after)) continue
        for (const [key, value] of after) known.set(key, value)
        stamp = [...known].sort(([left], [right]) => left.localeCompare(right))
        profileDirty = true
        graphDirty = true
        return true
      }
      throw new Error('memory authority changed repeatedly during targeted refresh')
    }
    if (same(stamp, authorityStamp(store))) return false
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = authorityStamp(store)
      const loadedProjects = [...store.snapshot().keys()].filter(key => key.startsWith('project:')).map(key => key.slice(8))
      const projectKeys = new Set([...loadedProjects, ...store.listProjects()])
      store.refreshScope('global', null)
      for (const key of projectKeys) store.refreshScope('project', key)
      const after = authorityStamp(store)
      if (!same(before, after)) continue
      stamp = after
      profileDirty = true
      graphDirty = true
      armProfile()
      return true
    }
    throw new Error('memory authority changed repeatedly during refresh')
  }

  const loadStarted = performance.now()
  if (loadCache()) {
    metrics.cacheHit = true
    metrics.loadMs = performance.now() - loadStarted

  } else {
    rebuild()
    // The live index is already complete. The first disk checkpoint is
    // optional and can run after the host starts accepting turns.
    // Keep repair notifications and synchronous one-shot clients unchanged.
    if (backgroundStartup && !hadCache && (deferFirst() || largeCache()) && !store.stats().some(s => s.corrupt)) scheduleCache()
    else if (saveCache() && hadCache) onRecovery('cache-rebuilt')
  }
  armProfile()

  // Validate a replacement before publishing it. Authority files are never
  // reconstructed from an index and an inconsistent scan cannot be committed.
  let nextSizeRetry = 0, nextForcedRepair = 0, nextAudit = 0, indexProblem = false
  let expectedSize = index.size, disposed = false
  function ensureIndexSize() {
    if (index.size === expectedSize || disposed || clock() < nextSizeRetry) return
    // Back off only a failed check. A later mismatch after a verified repair
    // is a new fault, even if the two searches arrived in the same tick.
    nextSizeRetry = clock() + 60_000
    checkIndex()
  }
  async function inspectIndex(ready = () => true, idle = false) {
    if (idle && clock() < nextAudit) return
    const interrupted = {state:'interrupted'}
    if (disposed || !ready()) return interrupted
    synchronize()
    const base = stamp
    let records = 0, scanned = 0, matches = true
    for (const scope of store.snapshot().values()) {
      const map = scope.records
      const entries = map.indexEntries ? map.indexEntries() : map.entries()
      for (const [id, row] of entries) {
        if (++scanned % 1024 === 0) {
          await yieldToHost()
          if (disposed || !ready() || base !== stamp) return interrupted
        }
        if (typeof row !== 'number' && hotRecord(row).status === 'deleted') continue
        records++
        if (!index.matchesEntry(id, row, map.resolve)) matches = false
      }
    }
    if (disposed || !ready() || base !== stamp || !same(base, authorityStamp(store))) return interrupted
    nextAudit = clock() + 30 * 60_000
    if (store.stats().some(s => s.corrupt)) {
      indexProblem = true
      return {state:'blocked', records, indexed:index.size}
    }
    if (matches && index.size === records) {
      indexProblem = false
      expectedSize = records
      nextSizeRetry = 0
      return {state:'ready', records, indexed:index.size}
    }
    return checkIndex()
  }
  function checkIndex({ force = false } = {}) {
    indexProblem = true
    synchronize()
    const records = store.listAll()
    const valid = () => !store.stats().some(s => s.corrupt) && same(stamp, authorityStamp(store))
    const result = state => ({ state, records:records.length, indexed:index.size })
    if (!valid()) return result('blocked')
    if (!force && index.matchesRecords(records)) {
      expectedSize = index.size
      nextSizeRetry = 0
      indexProblem = false
      return result('ready')
    }
    const replacement = new MemoryIndex({ accelerateRebuild:true }).rebuild(records)
    if (!replacement.matchesRecords(records)) return result('blocked')
    const snapshot = replacement.cacheSnapshot()
    if (!valid()) return result('blocked')
    index.restore(snapshot)
    expectedSize = index.size
    nextSizeRetry = 0
    checkpoint = null
    scheduleCache()
    indexProblem = false
    onRecovery('index-rebuilt')
    return result('repaired')
  }
  function search(...args) {
    const fallbacks = index.queryMetrics.fallbacks
    try {
      const result = index.search(...args)
      if (index.queryMetrics.fallbacks > fallbacks) onRecovery('rust-fallback')
      return result
    } catch (error) {
      if (clock() < nextForcedRepair || clock() < nextSizeRetry) throw error
      nextForcedRepair = clock() + 60_000
      if (checkIndex({ force:true }).state !== 'repaired') throw error
      return index.search(...args)
    }
  }

  store.setLifecycle({
    beforeWrite: synchronize,
    onRecallRevoke,
    onChange(event) {
      if (event.type === 'refresh') {
        const current = event.state.records
        for (const old of event.previousRecords) {
          if (old.status !== 'deleted' && !current.has(old.id)) index.remove(old.id)
        }
        for (const row of event.records) indexRevision(row)
        expectedSize = index.size
        profileDirty = true
        graphDirty = true
        return
      }
      const current = authorityStamp(store)
      const other = (entries) => entries.filter(([key]) => key !== event.state.key)
      const actual = current.find(([key]) => key === event.state.key)?.[1] ?? null
      if (!same(other(stamp), other(current)) || actual !== event.state.stamp) {
        rebuild()
        armProfile()
      } else {
        stamp = current
        if (event.type === 'remove') index.remove(event.id)
        for (const record of event.type === 'upsert' ? event.records : []) indexRevision(record)
        if (event.type === 'rewrite' && event.changed) index.rebuild(store.listAll())
        graphDirty = true
        if (event.type === 'rewrite' || [...(event.records ?? []), ...(event.previous ?? [])].some((record) => record?.kind === 'preference')) {
          profileDirty = true
        }
      }
      expectedSize = index.size
      scheduleCache()
    },
  })

  metrics.readyMs = performance.now() - started
  return { store, index, metrics, synchronize, search, checkIndex, inspectIndex, indexProblem: () => indexProblem,
    auditGuard() {
      const base = stamp
      return () => !disposed && base === stamp && same(base,authorityStamp(store))
    },
    refreshScope(scope, projectKey = null) { return store.refreshScope(scope, projectKey) },
    graph() { return currentGraph() },
    profile(limit, now = clock()) {
      const advanced = advanceProfileView(currentProfile(), now)
      if (advanced !== profile) { profile = advanced; armProfile(); scheduleCache() }
      return profileViewResult(profile, { limit, now })
    },
    dispose() {
      disposed = true
      if (timer !== null) clearTimeout(timer)
      if (profileTimer !== null) clearTimeout(profileTimer)
      if (cacheJob && Atomics.exchange(cacheJob.phase, 0, CANCELLED) === PREPARING) {
        void cacheJob.worker.terminate()
      }
      store.setLifecycle()
    },
  }
}
