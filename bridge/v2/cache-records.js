/** Store complete records in compressed blocks; parse individual records on use. */
import { newestRows } from './lexical-rebuild.js'
import { hash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

export const CACHE_FILE = 'derived-index-v1.bin'
const META_FIELDS = ['id', 'kind', 'status', 'scope', 'projectKey', 'validFrom', 'validTo', 'updatedAt', 'observedAt', 'confidence', 'importance', 'topic', 'revision']
const BLOCK_SIZE = 128 * 1024
const lazy = new WeakMap()
const authority = new WeakMap()
const DEFERRED = Symbol('unloaded record field')
const digest = (text) => `\0${hash('sha256', text, 'base64')}`

// The normal record shape is created in its authority order so filling it in
// does not change enumeration order or turn the search metadata into a slow
// dictionary object. Unusual or older shapes take the general path below.
function recordTarget() {
  return { id: undefined, kind: undefined, scope: undefined, projectKey: undefined, content: DEFERRED,
    topic: undefined, tags: DEFERRED, sourceRefs: DEFERRED, observedAt: undefined, validFrom: undefined,
    validTo: undefined, confidence: undefined, importance: undefined, status: undefined, revision: undefined,
    supersedesId: DEFERRED, evidenceRole: DEFERRED, captureKey: DEFERRED, captureTaskId: DEFERRED,
    quoted: DEFERRED, contentHash: DEFERRED, recallCount: DEFERRED, lastRecalledAt: DEFERRED,
    pinned: DEFERRED, createdAt: DEFERRED, updatedAt: undefined }
}
const RECORD_KEYS = Object.keys(recordTarget())

/** Metadata reads do not need to pass through the lazy-record proxy. */
export function hotRecord(record) { return lazy.get(record)?.target ?? record }

// Optional flags in the disposable cache: an older cache has no hints and
// always falls through to the original fields. Never grant access from a hint.
const KNOWN = 1, PINNED = 2, EXCERPT = 4, NO_CAPTURE_LINKS = 8, NO_CAPTURE_KEY = 16

// False positives go through the ordinary full-hash comparison. Zero is the
// conservative path for missing fields and caches from earlier releases.
export const contentBucket = hash => typeof hash === 'string' ? parseInt(hash.slice(0,8),16) >>> 0 : 0
export function hasExcerptOrigin(row) {
  const info = lazy.get(row)
  if (info && !info.loaded && info.flags && !(info.flags & EXCERPT)) return false
  return row.evidenceRole === 'user' && !row.quoted && row.captureTaskId &&
    typeof row.captureKey === 'string' && row.captureKey.startsWith(row.captureTaskId + ':')
}

export function isPinned(row) {
  const info = lazy.get(row)
  return info && !info.loaded && info.flags ? (info.flags & PINNED) !== 0 : Boolean(row.pinned)
}

/** Remember the exact committed JSON when a record is read or written. */
export function rememberAuthority(record, json) {
  const info = lazy.get(record)
  if (info) {
    const previous = info.persisted ?? bytesOf(info).toString('utf8')
    const changed = info.dirty || previous !== json
    if (previous !== json) info.persisted = json
    info.dirty = false
    return changed
  } else {
    const previous = authority.get(record)
    const changed = previous === undefined || (previous.startsWith('\0')
      ? digest(json) !== previous
      : json !== previous && json !== JSON.stringify(JSON.parse(previous)))
    authority.set(record, json)
    return changed
  }
}

// Keep the normal window small. Out-of-order joins can cycle through many
// blocks, so temporarily keep more only after an evicted block is requested.
const NORMAL_BYTES = 8 * 1024 * 1024, SCAN_BYTES = 64 * 1024 * 1024
function trimBlocks(data, limit) {
  while (data.live > limit && data.cache.size) {
    const id = data.cache.keys().next().value
    data.live -= data.cache.get(id).byteLength
    data.cache.delete(id)
  }
}

function coolDown(ref) {
  const data = ref.deref()
  if (!data) return
  data.timer = null
  data.seen.fill(0)
  trimBlocks(data, NORMAL_BYTES)
}

function blockOf(data, id) {
  let block = data.cache.get(id)
  if (block !== undefined) return block
  block = inflateRawSync(data.raw.subarray(data.blockOffsets[id], data.blockOffsets[id + 1]))
  if (block.byteLength > NORMAL_BYTES) return block
  if (data.timer) data.timer.refresh()
  else if (data.seen[id]) data.timer = setTimeout(coolDown, 1500, new WeakRef(data)).unref()
  data.seen[id] = 1
  trimBlocks(data, (data.timer ? SCAN_BYTES : NORMAL_BYTES) - block.byteLength)
  data.cache.set(id, block)
  data.live += block.byteLength
  return block
}

function bytesOf(state) {
  return state.persisted === undefined ? blockOf(state.data, state.block).subarray(state.start, state.end) : Buffer.from(state.persisted)
}

function materialize(target) {
  const state = lazy.get(target)
  if (state.loaded) return
  const object = JSON.parse(bytesOf(state).toString('utf8'))
  const keys = Object.keys(object)
  if (keys.length === RECORD_KEYS.length && keys.every((key, i) => key === RECORD_KEYS[i])) {
    // The canonical shape already has writable data properties in authority order.
    Object.assign(target, object)
  } else {
    for (const key of Reflect.ownKeys(target)) Reflect.deleteProperty(target, key)
    Object.defineProperties(target, Object.getOwnPropertyDescriptors(object))
  }
  state.loaded = true
}

/** Read bodies for a complete view without repeatedly inflating the same cache blocks. */
export function materializeRecordBodies(records) {
  const pending = []
  for (const record of records) {
    const state = lazy.get(record)
    if (state && !state.loaded) pending.push(state)
  }
  pending.sort((left, right) => left.block - right.block)
  for (const state of pending) materialize(state.target)
}

function hasUnloadedField(target, key) {
  if (!Object.hasOwn(target, key) || target[key] === DEFERRED) return true
  if (target[key] !== undefined) return false
  const index = META_FIELDS.indexOf(key)
  return index >= 0 && (lazy.get(target).present & (1 << index)) === 0
}

const handler = {
  get(target, key, receiver) {
    if (!lazy.get(target).loaded && hasUnloadedField(target, key)) materialize(target)
    return Reflect.get(target, key, receiver)
  },
  has(target, key) {
    if (!lazy.get(target).loaded && hasUnloadedField(target, key)) materialize(target)
    return Reflect.has(target, key)
  },
  ownKeys(target) { materialize(target); return Reflect.ownKeys(target) },
  getOwnPropertyDescriptor(target, key) { materialize(target); return Reflect.getOwnPropertyDescriptor(target, key) },
  set(target, key, value) { materialize(target); lazy.get(target).dirty = true; return Reflect.set(target, key, value) },
  deleteProperty(target, key) { materialize(target); lazy.get(target).dirty = true; return Reflect.deleteProperty(target, key) },
  defineProperty(target, key, descriptor) { materialize(target); lazy.get(target).dirty = true; return Reflect.defineProperty(target, key, descriptor) },
  preventExtensions(target) { materialize(target); return Reflect.preventExtensions(target) },
  setPrototypeOf(target, prototype) { materialize(target); lazy.get(target).dirty = true; return Reflect.setPrototypeOf(target, prototype) },
}

/** Pack every current authority revision; index/graph use ordinal references. */
export function packRecords(scopes, index, graph) {
  return packRecordChunks(scopes, index, graph, false).next().value
}

// A host with an already-built index can share it during initial packing.
// The caller abandons the iterator on any intervening authority change.
export function* packRecordChunks(scopes, index, graph, cooperative = true) {
  let deadline = performance.now() + 5
  const all = [], packedScopes = [], ordinals = new Map()
  for (const [key, state] of scopes) {
    const start = all.length
    for (const record of state.records.values()) { ordinals.set(record, all.length); all.push(record) }
    const { records, aggregate: _aggregate, ...scope } = state
    packedScopes.push([key, { ...scope, start, count: all.length - start }])
  }
  const columns = META_FIELDS.map(() => ({ values: [], refs: new Uint32Array(all.length), ids: new Map() }))
  const flags = new Uint8Array(all.length)
  const buckets = new Uint32Array(all.length)
  const blockIds = new Uint32Array(all.length), starts = new Uint32Array(all.length), lengths = new Uint32Array(all.length)
  const compressed = [], blockOffsets = [0]
  // Keep one bounded scratch block. Encoding every row into its own
  // Buffer and then joining the block duplicates the full corpus in churn.
  let staging = null, bytesInBlock = 0
  const flush = () => {
    if (!bytesInBlock) return
    const block = deflateRawSync(staging.subarray(0, bytesInBlock), { level: 1 })
    compressed.push(block)
    blockOffsets.push(blockOffsets.at(-1) + block.length)
    bytesInBlock = 0
    if (staging.length > BLOCK_SIZE) staging = null
  }
  for (let i = 0; i < all.length; i += 1) {
    if (cooperative && !(i % 64) && performance.now() >= deadline) {
      yield
      deadline = performance.now() + 5
    }
    const record = all[i], info = lazy.get(record), object = info?.target ?? record
    // Direct object edits are not committed revisions. Never persist them in a
    // derived snapshot that would then disagree with the unchanged JSONL.
    if (info?.dirty) throw new Error('record changed without an authority revision')
    flags[i] = info && !info.loaded ? info.flags
      : KNOWN | (object.pinned ? PINNED : 0) | (hasExcerptOrigin(object) ? EXCERPT : 0) |
        (!object.captureTaskId && !object.sourceRefs?.length ? NO_CAPTURE_LINKS : 0) |
        (object.captureKey == null ? NO_CAPTURE_KEY : 0)
    buckets[i] = info && !info.loaded ? info.bucket : contentBucket(object.contentHash)
    for (let j = 0; j < META_FIELDS.length; j += 1) {
      const field = META_FIELDS[j]
      if (info && !info.loaded && (info.present & (1 << j)) === 0) continue
      if (!Object.hasOwn(object, field)) continue
      const column = columns[j], value = object[field]
      let id = column.ids.get(value)
      if (id === undefined) { id = column.values.length + 1; column.ids.set(value, id); column.values.push(value) }
      column.refs[i] = id
    }
    let bytes, remember = false
    if (info) {
      bytes = bytesOf(info)
      if (info.loaded) {
        const json = JSON.stringify(record), original = bytes.toString('utf8')
        if (json !== original && json !== JSON.stringify(JSON.parse(original))) {
          throw new Error('record changed without an authority revision')
        }
      }
    } else {
      const json = JSON.stringify(record), original = authority.get(record)
      const matches = original !== undefined && (original.startsWith('\0')
        ? digest(json) === original
        : json === original || json === JSON.stringify(JSON.parse(original)))
      if (!matches) {
        throw new Error('record changed without an authority revision')
      }
      remember = !original.startsWith('\0')
      bytes = json
    }
    const size = typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.length
    if (bytesInBlock && bytesInBlock + size > BLOCK_SIZE) flush()
    if (!staging || staging.length < size) staging = Buffer.allocUnsafe(Math.max(BLOCK_SIZE, size))
    blockIds[i] = compressed.length
    starts[i] = bytesInBlock
    lengths[i] = size
    const written = typeof bytes === 'string' ? staging.write(bytes, bytesInBlock, size) : bytes.copy(staging, bytesInBlock)
    if (written !== size) throw new Error('incomplete record encoding')
    if (remember) authority.set(record, digest(staging.subarray(bytesInBlock, bytesInBlock + size)))
    bytesInBlock += size
  }
  flush()
  const references = (records, source) => Int32Array.from(records, (record) => {
    if (record === null) return -1
    const ordinal = ordinals.get(record)
    if (ordinal === undefined) throw new Error(`${source} does not match authority record ${record.id}`)
    return ordinal
  })
  return { scopes: packedScopes,
    records: { flags, buckets, columns: columns.map(({ values, refs }) => ({ values, refs })), blockIds, starts, lengths,
      blockOffsets: Uint32Array.from(blockOffsets), raw: Buffer.concat(compressed) },
    index: { ...index, slots: references(index.slots, 'index') }, graph: { ...graph, records: references(graph.records, 'graph') } }
}

// Keep the id lookup eager, but build a shared record view only when a reader
// requests it. The store, index and graph must all return that same object.
class CachedScopeMap extends Map {
  constructor(resolve, columns, flags, buckets, targets) {
    super()
    this.resolve = resolve
    this.flags = flags
    this.buckets = buckets
    this.kind = columns[META_FIELDS.indexOf('kind')]
    this.topic = columns[META_FIELDS.indexOf('topic')]
    this.status = columns[META_FIELDS.indexOf('status')]
    this.updated = columns[META_FIELDS.indexOf('updatedAt')]
    this.observed = columns[META_FIELDS.indexOf('observedAt')]
    this.confidence = columns[META_FIELDS.indexOf('confidence')]
    this.targets = targets
  }

  // A count must not turn every ordinal into a permanent proxy. Read
  // edited rows and previously materialized targets in preference to columns.
  scanSummary(visit) {
    const { kind, status, confidence, updated, observed, targets } = this
    for (const n of super.values()) {
      const row = typeof n === 'number' ? targets[n] : hotRecord(n)
      if (row) {
        visit(row.status, row.kind, row.confidence, row.updatedAt, row.observedAt)
      } else {
        visit(status.values[status.refs[n]-1], kind.values[kind.refs[n]-1],
          confidence.values[confidence.refs[n]-1], updated.values[updated.refs[n]-1],
          observed.values[observed.refs[n]-1])
      }
    }
  }

  // New revisions are already full records; untouched entries are ordinals.
  // Select from the numeric columns before constructing any proxies.
  shortlist(excerpts, limit, metrics, match) {
    const rows = []
    const { status, updated, flags } = this
    for (const value of super.values()) {
      if (typeof value === 'number') {
        if (excerpts && flags?.[value] && !(flags[value] & EXCERPT)) continue
        if (status.values[status.refs[value]-1] === 'deleted') continue
        if (match && !match(status.values[status.refs[value]-1], this.kind.values[this.kind.refs[value]-1],
          this.topic.values[this.topic.refs[value]-1])) continue
      } else if (hotRecord(value).status === 'deleted' || (excerpts && !hasExcerptOrigin(value))) continue
      else if (match && !match(value.status,value.kind,value.topic)) continue
      rows.push(value)
    }
    const time = v => (typeof v === 'number' ? updated.values[updated.refs[v]-1] : hotRecord(v).updatedAt) ?? 0
    return newestRows(rows, time, metrics, limit).map(v => typeof v === 'number' ? this.resolve(v) : v)
  }
  // The negative hint skips unrelated bodies only. Always read tombstones,
  // older snapshots without the hint and records appended since the snapshot.
  *captureRows(duplicates) {
    for (const v of super.values()) {
      if (typeof v !== 'number') { yield v; continue }
      if (this.status.values[this.status.refs[v]-1] !== 'deleted') {
        if (!duplicates && (this.flags?.[v] & NO_CAPTURE_LINKS)) continue
        if (duplicates && (this.flags?.[v] & NO_CAPTURE_KEY) && this.buckets?.[v] && !duplicates.has(this.buckets[v])) continue
      }
      yield this.resolve(v)
    }
  }
  // Read-only index checks compare ordinals from the same cache directly.
  // Leave untouched record bodies compressed and avoid constructing proxies.
  *indexEntries() {
    for (const [id, value] of super.entries()) {
      const status = typeof value === 'number' ? this.status.values[this.status.refs[value]-1] : hotRecord(value).status
      if (status !== 'deleted') yield [id,value]
    }
  }
  get(id) { const value = super.get(id); return typeof value === 'number' ? this.resolve(value) : value }
  *values() { for (const id of this.keys()) yield this.get(id) }
  *entries() { for (const id of this.keys()) yield [id, this.get(id)] }
  [Symbol.iterator]() { return this.entries() }
  forEach(callback, receiver) {
    for (const [id, record] of this) callback.call(receiver, record, id, this)
  }
}

/** Restore lightweight records; opening a search hit parses only that record. */
export function unpackRecords(data) {
  const { columns, blockIds, starts, lengths, blockOffsets, raw, flags, buckets } = data.records ?? {}
  if (!Array.isArray(columns) || columns.length !== META_FIELDS.length || !(blockIds instanceof Uint32Array) ||
      (flags !== undefined && (!(flags instanceof Uint8Array) || flags.length !== blockIds.length)) ||
      (buckets !== undefined && (!(buckets instanceof Uint32Array) || buckets.length !== blockIds.length)) ||
      !(starts instanceof Uint32Array) || !(lengths instanceof Uint32Array) || !(blockOffsets instanceof Uint32Array) ||
      !Buffer.isBuffer(raw) || starts.length !== blockIds.length || lengths.length !== blockIds.length ||
      blockOffsets.length < 1 || blockOffsets[0] !== 0 || blockOffsets.at(-1) !== raw.length ||
      !Array.isArray(data.scopes) || !(data.index?.slots instanceof Int32Array) || !(data.graph?.records instanceof Int32Array) ||
      columns.some((column) => (!Array.isArray(column.values) && !(column.values instanceof Float64Array)) ||
        !(column.refs instanceof Uint32Array) || column.refs.length !== blockIds.length)) {
    throw new Error('invalid packed memory records')
  }
  const storage = { raw, blockOffsets, cache: new Map(), live: 0,
    seen: new Uint8Array(blockOffsets.length - 1), timer: null }
  const records = new Array(blockIds.length), targets = new Array(blockIds.length)
  // Validate ordinals and column references once; no allocation per record.
  for (let i = 0; i < records.length; i++) {
    if (blockIds[i] + 1 >= blockOffsets.length || blockOffsets[blockIds[i]] > blockOffsets[blockIds[i] + 1] ||
        typeof columns[0].values[columns[0].refs[i] - 1] !== 'string') throw new Error('invalid cached record')
  }
  for (const { values, refs } of columns) {
    for (let i = 0; i < refs.length; i++) {
      if (refs[i] > values.length) throw new Error('invalid cached metadata')
    }
  }
  // Only fields used by the rank filter. Assign every field on every pass,
  // including absent values, so a previous project or expiry cannot leak.
  const field = name => columns[META_FIELDS.indexOf(name)]
  const kind = field('kind'), topic = field('topic'), updated = field('updatedAt')
  const status = field('status'), scope = field('scope'), project = field('projectKey')
  const from = field('validFrom'), to = field('validTo')
  function rankAt(i, out) {
    if (targets[i]) return targets[i]
    out.status = status.values[status.refs[i] - 1]
    out.scope = scope.values[scope.refs[i] - 1]
    out.projectKey = project.values[project.refs[i] - 1]
    out.validFrom = from.values[from.refs[i] - 1]
    out.validTo = to.values[to.refs[i] - 1]
    out.kind = kind.values[kind.refs[i] - 1]
    out.topic = topic.values[topic.refs[i] - 1]
    out.updatedAt = updated.values[updated.refs[i] - 1]
    return out
  }
  function hotAt(i) {
    if (targets[i]) return targets[i]
    const target = recordTarget()
    for (let j = 0; j < columns.length; j++) {
      const ref = columns[j].refs[i]
      if (ref) target[META_FIELDS[j]] = columns[j].values[ref - 1]
    }
    return targets[i] = target
  }
  function recordAt(i) {
    if (records[i]) return records[i]
    const target = hotAt(i)
    let present = 0
    for (let j = 0; j < columns.length; j++) if (columns[j].refs[i]) present |= 1 << j
    const state = { target, flags:flags?.[i] ?? 0, bucket:buckets?.[i] ?? 0, data: storage,
      block: blockIds[i], start: starts[i], end: starts[i] + lengths[i], present, loaded: false, dirty: false }
    const proxy = new Proxy(target, handler)
    lazy.set(target, state)
    lazy.set(proxy, state)
    return records[i] = proxy
  }
  const scopes = new Map()
  let cursor = 0
  for (const [key, packed] of data.scopes) {
    if (!packed || packed.start !== cursor || !Number.isInteger(packed.count) || packed.count < 0 || cursor + packed.count > records.length) {
      throw new Error('invalid packed memory scope')
    }
    const { start, count, ...state } = packed
    state.records = new CachedScopeMap(recordAt, columns, flags, buckets, targets)
    for (let i = start; i < start + count; i += 1) state.records.set(columns[0].values[columns[0].refs[i] - 1], i)
    scopes.set(key, state)
    cursor += count
  }
  if (cursor !== records.length) throw new Error('missing packed memory scope')
  function dereference(ordinals, resolve) {
    const out = new Array(ordinals.length)
    for (let i = 0; i < out.length; i++) {
      const ordinal = ordinals[i]
      if (ordinal < -1 || ordinal >= records.length) throw new Error('invalid packed memory reference')
      out[i] = ordinal === -1 ? null : resolve(ordinal)
    }
    return out
  }
  return { scopes, index: { ...data.index, slots: dereference(data.index.slots, i => i), recordAt, hotAt, rankAt },
    graph: { ...data.graph, records: dereference(data.graph.records, recordAt) } }
}
