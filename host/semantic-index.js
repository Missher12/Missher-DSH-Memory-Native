/** Derived, profile-local vectors. Search results always point back to live authority. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, appendFile, writeFile, rename, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { isValidProjectKey } from './paths.js'
import { EMBEDDING_MODEL, LocalEmbedding } from './embedding.js'
import { RECALL_LOOKUP_BATCH_SIZE } from './recall.js'

const digest = text => createHash('sha256').update(text).digest('hex')
// Cache bytes are Float32. Validate the same representation in memory without
// a Base64 round trip. Keep query precision and the left-to-right sum unchanged.
const vectorKey = (record, contentHash, offset, text) =>
  digest(`${record.id}\0${record.revision}\0${contentHash}\0${offset}\0${text}`)
const DIMENSIONS = 384
const encode = vector => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64')
function dot(a, b) {
  let sum = 0
  for (let i = 0; i < DIMENSIONS; i++) sum += a[i] * b[i]
  return sum
}

function validVector(vector) {
  if (vector.length !== DIMENSIONS) return null
  let squared = 0
  for (let i = 0; i < DIMENSIONS; i++) squared += vector[i] * vector[i]
  const norm = Math.sqrt(squared)
  // NaN and either infinity fail these comparisons.
  return norm > .99 && norm < 1.01 ? vector : null
}

function modelVector(values) {
  if (values?.length !== DIMENSIONS) return null
  return validVector(new Float32Array(values))
}

function decode(text) {
  if (typeof text !== 'string' || text.length !== 2048) return null
  const bytes = Buffer.from(text, 'base64')
  if (bytes.length !== 1536) return null
  return validVector(new Float32Array(new Uint8Array(bytes).buffer))
}

const eligible = (record, projectKey) => record.scope === 'global' ||
  record.scope === 'project' && record.projectKey === projectKey
// Share only a global memory's numeric projection inside this profile.
// Notes and source passages carry their own per-project grants.
const shareable = record => record?.scope === 'global' && record.kind !== 'knowledge' && record.kind !== 'source'
const indexable = (record, projectKey) => eligible(record, projectKey) &&
  ['active', 'superseded'].includes(record.status) && !record.quoted
export const STRONG_SEMANTIC_SCORE = 0.8
const PASSAGE_BATCH = 4

function* passageWindows(section, keepStatements) {
  for (let start = 0; start < section.length;) {
    let end = Math.min(start + 420, section.length)
    if (keepStatements && end < section.length) {
      const boundary = section.lastIndexOf('\n', end)
      if (boundary > start) end = boundary
    }
    yield [start, section.slice(start, end)]
    if (end === section.length) return
    start = keepStatements && section[end] === '\n' ? end + 1 : end - 64
  }
}

export class SemanticRecallIndex {
  #root
  #engine
  #engineFactory
  #enabled
  #projects = new Map()
  #global
  #globalKeys
  #running = null
  #preparing = null
  #prepareGeneration = 0
  #prepareAction = null
  #disposed = false
  #error = null
  #options
  #retryAt = 0
  #recovering = false
  #preparedChunks = 0
  #warming = null
  #prefetched = new Map()
  #prefetchTail = Promise.resolve()
  #prefetching = new Set()
  #speculation = new AbortController()

  constructor(root, options = {}) {
    this.#root = root
    this.#enabled = options.enabled !== false
    this.#options = options
    this.#engineFactory = () => options.engine ?? new LocalEmbedding(options)
    this.#engine = this.#engineFactory()
  }

  #fail(error) {
    if (this.#disposed || error?.name === 'AbortError') return
    this.#error = 'model-preparation-failed'
    this.#retryAt = Date.now() + (this.#options.retryDelayMs ?? 60_000)
    this.#recovering = true
  }

  #restored() {
    if (!this.#disposed && this.#recovering && !this.#error && this.status().state === 'ready') {
      this.#recovering = false
      this.#options.onRecovery?.('semantic-restored')
    }
  }

  status() {
    let indexed = 0, total = 0, queued = 0
    const counted = new Set()
    for (const scope of this.#projects.values()) {
      for (const [key, entry] of scope.entries) {
        if (shareable(entry.record)) {
          if (counted.has(key)) continue
          counted.add(key)
        }
        total++
        if (scope.vectors.has(key)) indexed++
        else if (scope.pending.has(key)) queued++
      }
    }
    return { model: EMBEDDING_MODEL, state: !this.#enabled ? 'disabled'
      : this.#preparing ? (this.#prepareAction === 'import' ? 'importing' : 'preparing')
      : this.#error ? 'failed'
      : this.#engine.state !== 'ready' ? this.#engine.state : indexed < total ? 'indexing' : 'ready',
      indexed, total, queued, preparedChunks: this.#preparedChunks,
      progress: this.#engine.progress ?? null,
      error: this.#error || this.#engine.error ? 'model-preparation-failed' : null }
  }

  async warmLocal() {
    if (!this.#enabled || this.#disposed || this.#preparing || this.#error) return
    if (this.#warming) return this.#warming
    if (this.#engine.state === 'ready') return
    this.#warming = Promise.resolve().then(() => this.#engine.warmLocal?.()).catch(() => {})
      .finally(() => { this.#warming = null })
    return this.#warming
  }

  // Only the ids of memories just delivered may enter the queue. Speculation
  // cannot populate a search corpus, write to disk or start a model download.
  prefetch(projectKey, ids, sessionId) {
    if (!this.#enabled || this.#disposed || !ids?.length || !isValidProjectKey(projectKey) ||
        !this.#engine.warmLocal || !this.#options.warmRecords || this.#prefetching.has(projectKey) ||
        this.#prefetching.size >= 4) return
    const selected = ids.slice(0, 4), {signal} = this.#speculation
    this.#prefetching.add(projectKey)
    this.#prefetchTail = this.#prefetchTail.then(async () => {
      await this.#warming
      await yieldToHost()
      if (signal.aborted || this.#disposed || this.#running || this.#preparing || this.#error ||
          this.#engine.state !== 'ready') return
      const batch = new Map()
      const scope = this.#projects.get(projectKey)
      for (const row of this.#options.warmRecords(projectKey, selected, sessionId)) {
        if (row.scope !== 'project' || row.status !== 'active' || !row.content || row.content.length > 420 ||
            !this.#live(row, projectKey)) continue
        const key = vectorKey(row, row.contentHash ?? digest(row.content), 0, row.content)
        if (!scope?.vectors.has(key) && !this.#prefetched.has(projectKey + ':' + key)) batch.set(key, row)
        if (batch.size === 4) break
      }
      if (!batch.size) return
      const output = await this.#engine.embed([...batch.values()].map(row => row.content), 'passage', {signal})
      if (signal.aborted || this.#disposed) return
      let i = 0
      for (const [key, row] of batch) {
        const v = modelVector(output[i++])
        if (v && this.#live(row, projectKey)) this.#prefetched.set(projectKey + ':' + key, v)
      }
      while (this.#prefetched.size > 32) this.#prefetched.delete(this.#prefetched.keys().next().value)
    }).catch(() => {}).finally(() => this.#prefetching.delete(projectKey))
    return this.#prefetchTail
  }

  clearPrefetch() {
    this.#stopPrefetch()
    this.#prefetched.clear()
  }

  #stopPrefetch() {
    if (!this.#prefetching.size) return
    this.#speculation.abort()
    this.#speculation = new AbortController()
  }

  async #passageVectors(batch, projectKey) {
    const missing = [], result = []
    for (const [key, entry] of batch) {
      // Another project may have completed this batch while we waited.
      const cached = shareable(entry.record) ? this.#global.vectors.get(key)
        : this.#prefetched.get(projectKey + ':' + key)
      if (!cached) missing.push(entry.text)
      result.push(cached)
    }
    if (!missing.length) return result
    const output = await this.#engine.embed(missing, 'passage')
    let i = 0
    return result.map(v => v ?? modelVector(output[i++]))
  }

  prepare({ action = 'prepare', sourceDir } = {}) {
    if (!this.#enabled || this.#disposed) throw new Error('本地语义召回当前不可用')
    this.clearPrefetch()
    if (action === 'cancel') {
      this.#prepareGeneration++
      this.#engine.cancel?.()
      this.#preparing = null
      this.#prepareAction = null
      this.#error = null
      return this.status()
    }
    if (!['prepare', 'retry', 'import'].includes(action)) throw new Error('无效的模型准备操作')
    if (this.#preparing && action === 'prepare') return this.status()
    if (this.#preparing) this.#engine.cancel?.()
    this.#error = null
    this.#retryAt = 0
    const previous = this.#preparing
    const generation = ++this.#prepareGeneration
    const task = (async () => {
      await previous?.catch(() => {})
      if (generation !== this.#prepareGeneration || this.#disposed) return
      await this.#runPreparation(action, sourceDir, generation)
    })().catch(error => {
      if (generation === this.#prepareGeneration && !this.#disposed && error?.name !== 'AbortError') {
        this.#fail(error)
      }
    }).finally(() => { if (generation === this.#prepareGeneration) { this.#preparing = null; this.#prepareAction = null } })
    this.#preparing = task
    this.#prepareAction = action
    return this.status()
  }

  async #runPreparation(action, sourceDir, generation) {
    if (action === 'retry') {
      this.#engine.dispose?.()
      this.#engine = this.#engineFactory()
      this.#error = null
      this.#retryAt = 0
    }
    if (action === 'import') {
      if (typeof sourceDir !== 'string' || sourceDir.trim() === '') throw new Error('请选择模型文件夹')
      await this.#engine.importModel?.(sourceDir)
    } else {
      await this.#engine.prepare?.()
    }
    if (generation !== this.#prepareGeneration || this.#disposed) return
    this.#error = null
    this.#pump()
  }

  #scope(projectKey) {
    if (this.#projects.has(projectKey)) return this.#projects.get(projectKey)
    const dir = join(this.#root, '.cache', 'semantic', EMBEDDING_MODEL)
    this.#global ??= this.#cache(join(dir, 'shared', 'global.jsonl'))
    const scope = this.#cache(join(dir, projectKey + '.jsonl'))
    Object.assign(scope, { entries: new Map(), records: new Map(), pending: new Map(), queue: [], datedSearches: new Set(),
      readers: 0, waiting: new Map(), queueCursor: 0, queueDead: 0, reconciled: false })
    this.#projects.set(projectKey, scope)
    return scope
  }

  #cache(file) {
    const scope = { file, vectors: new Map(), persistTail: Promise.resolve(), tombstones: 0, bytes: 0 }
    scope.loading = (async () => {
      try {
        const info = await stat(file)
        scope.bytes = info.size
        const input = createReadStream(file), lines = createInterface({ input, crlfDelay: Infinity })
        for await (const line of lines) {
          if (this.#disposed) { lines.close(); input.destroy(); return }
          try {
            const item = JSON.parse(line)
            if (!/^[a-f0-9]{64}$/u.test(item.key)) continue
            if (item.deleted === true) { scope.vectors.delete(item.key); continue }
            const vector = decode(item.vector)
            if (vector) scope.vectors.set(item.key, vector)
          } catch { /* A derived interrupted tail is rebuilt from authority. */ }
        }
      } catch (error) { if (error.code !== 'ENOENT') scope.cacheError = error.message }
    })()
    return scope
  }

  async #append(scope, rows) {
    if (this.#disposed || rows.length === 0) return
    const data = rows.map(row => JSON.stringify(row) + '\n').join('')
    scope.persistTail = scope.persistTail.catch(() => {}).then(async () => {
      if (this.#disposed) return
      // Most batches append to an existing cache. Recover if it was evicted.
      try { await appendFile(scope.file, data, { mode: 0o600 }) }
      catch (error) {
        if (error.code !== 'ENOENT') throw error
        await mkdir(join(scope.file, '..'), { recursive: true, mode: 0o700 })
        await appendFile(scope.file, data, { mode: 0o600 })
      }
      scope.bytes += Buffer.byteLength(data)
    })
    await scope.persistTail
  }

  async #tombstone(scope, keys) {
    if (!keys.length) return
    scope.tombstones += keys.length
    await this.#append(scope, keys.map(key => ({ key, deleted: true })))
    if (scope.tombstones < 256 || this.#disposed) return
    const compacted = [...scope.vectors].filter(([key]) => !shareable(scope.entries?.get(key)?.record))
      .map(([key, vector]) => ({ key, vector: encode(vector) }))
    scope.persistTail = scope.persistTail.catch(() => {}).then(async () => {
      if (this.#disposed) return
      await mkdir(join(scope.file, '..'), { recursive: true, mode: 0o700 })
      const temporary = scope.file + '.' + process.pid + '.tmp'
      const data = compacted.map(row => JSON.stringify(row) + '\n').join('')
      await writeFile(temporary, data, { mode: 0o600 })
      await rename(temporary, scope.file)
      scope.bytes = Buffer.byteLength(data)
      scope.tombstones = 0
    })
    await scope.persistTail
  }

  #enqueue(scope, key, entry) {
    if (scope.vectors.has(key) || (entry.datedOnly && !entry.record.noteReferenceTimes?.some(Number.isFinite))) return
    if (scope.pending.has(key)) {
      scope.pending.set(key, entry)
      return
    }
    scope.pending.set(key, entry)
    scope.queue.push(key)
  }

  #compactQueue(scope) {
    const remaining = scope.queue.length - scope.queueCursor
    if (scope.queueCursor < 1024 && scope.queueDead < 1024 && scope.queueDead <= remaining / 2) return
    scope.queue = scope.queue.slice(scope.queueCursor).filter(key => scope.pending.has(key))
    scope.queueCursor = 0
    scope.queueDead = 0
  }

  #removeRecord(scope, id, retired) {
    const previous = scope.records.get(id)
    if (!previous) return
    for (const key of previous.keys) {
      scope.entries.delete(key)
      if (scope.pending.delete(key)) scope.queueDead++
      if (scope.vectors.delete(key) && !shareable(previous.record)) retired.push(key)
    }
    scope.records.delete(id)
    this.#compactQueue(scope)
  }

  #datedNoteInUse(scope, record) {
    if (record.kind !== 'knowledge') return null
    for (const notes of scope.datedSearches) {
      const note = notes.get(record.id)
      if (note?.noteReferenceTimes?.some(Number.isFinite) && note.revision === record.revision &&
          note.contentHash === record.contentHash) return note
    }
    return null
  }

  #reconcile(scope, records, projectKey, partial, promoted) {
    const seen = new Set(), retired = []
    for (const record of records) {
      if (!indexable(record, projectKey)) continue
      seen.add(record.id)
      const previous = scope.records.get(record.id)
      const contentHash = typeof record.contentHash === 'string' ? record.contentHash : digest(String(record.content ?? ''))
      const unchanged = previous && previous.revision === record.revision && previous.contentHash === contentHash &&
        previous.status === record.status && previous.quoted === record.quoted
      if (unchanged) {
        const indexedRecord = this.#datedNoteInUse(scope, record) ?? record
        for (const key of previous.keys) {
          const entry = scope.entries.get(key)
          if (entry) {
            entry.record = indexedRecord
            if (!scope.vectors.has(key)) this.#enqueue(scope, key, entry)
          }
        }
        previous.record = indexedRecord
        continue
      }
      this.#removeRecord(scope, record.id, retired)
      const keys = [], later = [], sections = record.semanticSections ?? [String(record.content ?? '')]
      const knowledge = record.kind === 'knowledge'
      let offset = 0
      for (const part of sections) {
        const section = typeof part === 'string' ? part : part.text
        const datedOnly = typeof part !== 'string' && part.datedOnly === true
        for (const [from, text] of passageWindows(section, knowledge)) {
          const key = vectorKey(record, contentHash, offset + from, text)
          const entry = { record, text, datedOnly }
          keys.push(key)
          scope.entries.set(key, entry)
          if (shareable(record)) {
            this.#globalKeys.add(key)
            const cached = this.#global.vectors.get(key)
            const legacy = scope.vectors.get(key)
            if (cached) scope.vectors.set(key, cached)
            else if (legacy && this.#live(record, projectKey)) {
              this.#global.vectors.set(key, legacy)
              promoted.push({ key, vector: encode(legacy) })
            }
            // Retire old project-local copies lazily, after loading their value.
            if (legacy) retired.push(key)
          }
          if (knowledge && from > 0) later.push(key)
          else this.#enqueue(scope, key, entry)
          this.#preparedChunks++
        }
        offset += section.length
      }
      // Make the first passage of every section available before indexing
      // the rest of a long section in the same note.
      for (const key of later) this.#enqueue(scope, key, scope.entries.get(key))
      scope.records.set(record.id, { record, revision: record.revision, contentHash, status: record.status, quoted: record.quoted, keys })
    }
    // A date filter omits rows that are still authoritative for other turns.
    if (partial) return retired
    for (const [id, saved] of scope.records) {
      if (!seen.has(id) && !this.#datedNoteInUse(scope, saved.record)) this.#removeRecord(scope, id, retired)
    }
    if (!scope.reconciled) {
      for (const key of scope.vectors.keys()) if (!scope.entries.has(key) && scope.vectors.delete(key)) retired.push(key)
      scope.reconciled = true
    }
    return retired
  }

  #live(record, projectKey) {
    if (!eligible(record, projectKey) || !['active', 'superseded'].includes(record.status) || record.quoted) return false
    try { return typeof this.#options.isLive !== 'function' || this.#options.isLive(record, projectKey) === true }
    catch { return false }
  }

  #liveMany(hits, projectKey) {
    const eligibleHits = hits.filter(({ record }) => eligible(record, projectKey) &&
      ['active', 'superseded'].includes(record.status) && !record.quoted)
    if (typeof this.#options.isLiveMany !== 'function') return new Set(eligibleHits.filter(hit => this.#live(hit.record, projectKey)))
    try { return new Set(this.#options.isLiveMany(eligibleHits, projectKey)) }
    catch { return new Set() }
  }

  #takeBatch() {
    // A live lookup gets the next batch ahead of background catch-up.
    // Rotate peers after each batch so two foreground projects share turns.
    const scopes = [...this.#projects.entries()]
    if (scopes.length > 1) scopes.sort((a, b) => (b[1].readers > 0) - (a[1].readers > 0))
    const cleanup = []
    for (const [projectKey, scope] of scopes) {
      const retired = []
      const batch = []
      // A foreground reader may be waiting behind thousands of unrelated
      // historical passages in this same project. Keep the original queue for
      // catch-up and pull at most one eligible batch ahead of it.
      const next = new Set()
      fill: for (const lane of ['first', 'remaining']) {
        for (const waiter of scope.waiting.values()) {
          for (const key of waiter[lane]) {
            if (scope.pending.has(key)) next.add(key)
            else waiter[lane].delete(key)
            if (next.size === PASSAGE_BATCH) break fill
          }
        }
      }
      const priority = next.values()
      while (batch.length < PASSAGE_BATCH) {
        let key = priority.next().value
        if (key) scope.queueDead++
        else if (scope.queueCursor < scope.queue.length) key = scope.queue[scope.queueCursor++]
        else break
        const entry = scope.pending.get(key)
        if (!entry) continue
        scope.pending.delete(key)
        if (scope.entries.get(key) !== entry || scope.vectors.has(key)) continue
        if (entry.datedOnly && !entry.record.noteReferenceTimes?.some(Number.isFinite)) continue
        if (!this.#live(entry.record, projectKey)) {
          this.#removeRecord(scope, entry.record.id, retired)
          continue
        }
        batch.push([key, entry])
      }
      this.#compactQueue(scope)
      if (retired.length) cleanup.push({ scope, keys: retired })
      if (batch.length) {
        if (scopes.length > 1) {
          this.#projects.delete(projectKey)
          this.#projects.set(projectKey, scope)
        }
        return { scope, projectKey, batch, cleanup }
      }
    }
    return cleanup.length ? { cleanup } : null
  }

  #pump() {
    if (this.#running || this.#disposed || this.#error || !this.#enabled) return
    this.#running = (async () => {
      for (;;) {
        if (this.#disposed) return
        const work = this.#takeBatch()
        if (!work) return
        for (const item of work.cleanup ?? []) await this.#tombstone(item.scope, item.keys)
        if (!work.batch) continue
        const { scope, projectKey, batch } = work
        let vectors
        try {
          vectors = await this.#passageVectors(batch, projectKey)
          if (vectors.some(vector => !vector)) throw new Error('本地语义模型返回无效向量')
        }
        catch (error) {
          for (const [key, entry] of batch) if (scope.entries.get(key) === entry && !scope.vectors.has(key)) this.#enqueue(scope, key, entry)
          throw error
        }
        if (this.#disposed) return
        const rows = [], shared = [], retired = []
        for (let i = 0; i < batch.length; i++) {
          const [key, entry] = batch[i]
          if (scope.entries.get(key) !== entry || !this.#live(entry.record, projectKey)) {
            if (scope.entries.get(key) === entry) this.#removeRecord(scope, entry.record.id, retired)
            continue
          }
          const vector = vectors[i]
          scope.vectors.set(key, vector)
          if (shareable(entry.record)) {
            if (!this.#global.vectors.has(key)) {
              this.#global.vectors.set(key, vector)
              shared.push({ key, vector: encode(vector) })
            }
          } else rows.push({ key, vector: encode(vector) })
        }
        try { await Promise.all([this.#append(scope, rows), this.#append(this.#global, shared)]) }
        catch (error) {
          for (const { key } of shared) this.#global.vectors.delete(key)
          for (const [key, entry] of batch) {
            if (scope.entries.get(key) !== entry) continue
            scope.vectors.delete(key)
            this.#enqueue(scope, key, entry)
          }
          throw error
        }
        for (const [key, entry] of batch) {
          if (scope.entries.get(key) !== entry || !this.#live(entry.record, projectKey)) {
            if (scope.vectors.delete(key)) retired.push(key)
          }
        }
        const withdrawn = shared.filter(row => retired.includes(row.key)).map(row => row.key)
        for (const key of withdrawn) this.#global.vectors.delete(key)
        await this.#tombstone(this.#global, withdrawn)
        await this.#tombstone(scope, [...new Set(retired)])
        for (const [wake, { first, remaining }] of scope.waiting) {
          for (const [key] of batch) remaining.delete(key)
          if (!remaining.size || !scope.pending.size || batch.some(([key]) => first.has(key))) wake(scope.pending.size > 0)
        }
        await yieldToHost()
      }
    })().catch(error => {
      this.#fail(error)
    }).finally(() => { this.#running = null; this.#restored() })
  }

  async #readyForDeferredCorpus(signal, waitMs) {
    const engine = this.#engine
    if (engine.state === 'ready' || typeof engine.prepare !== 'function') return true
    let timer, stop
    const deadline = new Promise(resolve => {
      stop = () => resolve(false)
      timer = setTimeout(stop, waitMs)
    })
    signal?.addEventListener('abort', stop, { once: true })
    try {
      return await Promise.race([deadline, Promise.resolve().then(() => engine.prepare()).then(() => true, error => {
        if (this.#engine === engine && !this.#disposed && !signal?.aborted && error?.name !== 'AbortError') {
          this.#fail(error)
        }
        return false
      })])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
    }
  }

  async search(queries, records, { projectKey, signal, waitMs = 6000, eligibleForQuery, recordForQuery,
    partial = false, deferCorpus = false } = {}) {
    if (!this.#enabled || this.#disposed || signal?.aborted || !isValidProjectKey(projectKey)) return queries.map(() => [])
    this.#stopPrefetch()
    if (this.#error && Date.now() >= this.#retryAt) {
      this.#engine.dispose?.()
      this.#engine = this.#engineFactory()
      this.#error = null
    }
    // A projected source archive is only expanded if local embeddings can use it.
    if (deferCorpus && (this.#error || !await this.#readyForDeferredCorpus(signal, waitMs))) return queries.map(() => [])
    if (signal?.aborted || this.#disposed) return queries.map(() => [])
    const corpus = typeof records === 'function' ? await records() : records
    if (!corpus || signal?.aborted || this.#disposed) return queries.map(() => [])
    const positions = queries.map((_, index) => index).filter(index =>
      !eligibleForQuery || corpus.some(record => indexable(record, projectKey) && eligibleForQuery(record, index)))
    if (partial && (corpus.length === 0 || positions.length === 0)) return queries.map(() => [])
    const scope = this.#scope(projectKey)
    await Promise.all([scope.loading, this.#global.loading])
    if (signal?.aborted || this.#disposed) return queries.map(() => [])
    // Only the numeric vectors are shared. A concurrent partial reconciliation
    // can introduce a row or replace a revision while a query is embedding.
    const requestedRows = new Map()
    let hasDatedNotes = false
    for (const record of corpus) {
      if (!indexable(record, projectKey)) continue
      requestedRows.set(record.id, record)
      hasDatedNotes ||= record.kind === 'knowledge' && record.noteReferenceTimes?.some(Number.isFinite) === true
    }
    const requestedRecord = record => {
      if (!record) return null
      const requested = requestedRows.get(record.id)
      if (!requested || requested === record) return requested
      return requested.revision === record.revision && requested.contentHash === record.contentHash &&
        requested.kind === record.kind && requested.status === record.status && requested.scope === record.scope &&
        (requested.contentHash || requested.content === record.content) ? requested : null
    }
    scope.readers++
    if (hasDatedNotes) scope.datedSearches.add(requestedRows)
    try {
      this.#globalKeys ??= new Set(this.#global.vectors.keys())
      const promoted = [], withdrawn = []
      const retired = this.#reconcile(scope, corpus, projectKey, partial, promoted)
      if (!partial) {
        // Only a complete authoritative view can retire global revisions.
        for (const key of this.#globalKeys) {
          if (shareable(scope.entries.get(key)?.record)) continue
          this.#globalKeys.delete(key)
          if (this.#global.vectors.delete(key)) withdrawn.push(key)
          // Invalidate references and queued work in other open projects.
          // The next lookup supplies its own authorized replacement record.
          for (const peer of this.#projects.values()) {
            const record = peer.entries.get(key)?.record
            if (shareable(record)) this.#removeRecord(peer, record.id, [])
          }
        }
      }
      if (promoted.length) await this.#append(this.#global, promoted)
      if (withdrawn.length) await this.#tombstone(this.#global, withdrawn)
      await this.#tombstone(scope, retired)
      if (!scope.entries.size || this.#error || positions.length === 0 || signal?.aborted || this.#disposed) return queries.map(() => [])
      const keys = partial ? [...new Set(corpus.flatMap(record =>
        indexable(record, projectKey) ? scope.records.get(record.id)?.keys ?? [] : []))] : null
      this.#pump()
      const hits = queries.map(() => [])
      for (let start = 0; start < positions.length; start += RECALL_LOOKUP_BATCH_SIZE) {
        if (start > 0) await yieldToHost()
        if (signal?.aborted || this.#disposed) return queries.map(() => [])
        if (this.#error) break
        await this.#rankQueryBatch({
          queries, positions: positions.slice(start, start + RECALL_LOOKUP_BATCH_SIZE), hits, scope, projectKey,
          signal, waitMs, eligibleForQuery, recordForQuery, keys, requestedRecord,
        })
      }
      return signal?.aborted || this.#disposed ? queries.map(() => []) : hits
    } finally {
      scope.readers--
      if (hasDatedNotes) scope.datedSearches.delete(requestedRows)
    }
  }

  async #rankQueryBatch({ queries, positions, hits, scope, projectKey, signal, waitMs,
    eligibleForQuery, recordForQuery, keys, requestedRecord }) {
    const batch = new AbortController()
    let timer, stopWaiting
    const timeout = new Promise(resolve => {
      stopWaiting = () => { resolve(null); batch.abort() }
      timer = setTimeout(stopWaiting, waitMs)
    })
    signal?.addEventListener?.('abort', stopWaiting, { once: true })
    try {
      const vectors = await Promise.race([
        this.#engine.embed(positions.map(index => queries[index]), 'query', { signal: batch.signal }).catch(error => {
          if (!batch.signal.aborted) this.#fail(error)
          return null
        }),
        timeout,
      ])
      if (!vectors || signal?.aborted || this.#disposed) return
      if (positions.some((_, i) => !modelVector(vectors[i]))) {
        this.#fail(new Error('invalid query vector'))
        return
      }
      this.#restored()
      const indexing = this.#running
      // Decide readiness separately for each query. A cached global vector
      // or an ineligible historical row says nothing about current local work.
      const rank = () => {
        const first = new Set(), remaining = new Set()
        positions.forEach((queryIndex, index) => {
          const progress = indexing && { ready: false, local: false, pending: [], pendingLocal: [] }
          const ranked = this.#rank(scope, vectors[index], projectKey,
            eligibleForQuery && ((record, datedOnly) => eligibleForQuery(record, queryIndex, datedOnly)), keys,
            recordForQuery && (record => recordForQuery(record, queryIndex)), requestedRecord, progress)
          hits[queryIndex] = ranked
          if (!progress?.pending.length) return
          const needsLocal = progress.pendingLocal.length && !progress.local
          if (!needsLocal && ranked.some(hit => hit.score >= STRONG_SEMANTIC_SCORE)) return
          // Weak results still wait for the rest of their eligible set. They
          // neither wake on each batch nor wait for other queries' passages.
          for (const key of progress.pending) remaining.add(key)
          if (!progress.ready || needsLocal) {
            for (const key of needsLocal ? progress.pendingLocal : progress.pending.slice(0, PASSAGE_BATCH)) first.add(key)
          }
        })
        return remaining.size ? { first, remaining } : null
      }
      let pending = rank()
      while (pending) {
        const ready = Promise.withResolvers()
        scope.waiting.set(ready.resolve, pending)
        let more
        try { more = await Promise.race([ready.promise, indexing, timeout]) }
        finally { scope.waiting.delete(ready.resolve) }
        if (signal?.aborted || this.#disposed) return
        pending = rank()
        if (!more) break
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', stopWaiting)
    }
  }

  #rank(scope, vector, projectKey, eligibleForQuery, keys, recordForQuery, requestedRecord, progress) {
    const hits = new Map()
    for (const key of keys ?? scope.entries.keys()) {
      const candidate = scope.vectors.get(key)
      if (!candidate && !progress) continue
      const entry = scope.entries.get(key)
      const requested = requestedRecord(entry?.record)
      if (!requested || eligibleForQuery && !eligibleForQuery(requested, entry.datedOnly)) continue
      if (!candidate) {
        progress.pending.push(key)
        if (requested.scope === 'project' && progress.pendingLocal.length < PASSAGE_BATCH) progress.pendingLocal.push(key)
        continue
      }
      if (progress) {
        progress.ready = true
        progress.local ||= requested.scope === 'project'
      }
      const score = dot(candidate, vector)
      if (score < .7 || (hits.get(entry.record.id)?.score ?? 0) >= score) continue
      // Rank one winning passage per record. Materialize only the batches
      // that need an authority check, including refills after stale results.
      hits.set(entry.record.id, { requested, text: entry.text, score })
    }
    const ranked = [...hits.values()].sort((a, b) => b.score - a.score)
    const live = []
    for (let offset = 0; offset < ranked.length && live.length < 20; offset += 24) {
      const batch = ranked.slice(offset, offset + 24).map(({ requested, text, score }) => {
        const record = recordForQuery ? recordForQuery(requested) : requested
        return { record: { ...record, recallContent: text }, score, semantic: true, matched: [], termScores: [] }
      })
      const current = this.#liveMany(batch, projectKey)
      for (const hit of batch) if (current.has(hit)) live.push(hit)
    }
    return live.slice(0, 20)
  }

  async settle() {
    const preparation = this.#preparing
    await preparation?.catch(() => {})
    await this.#running
  }
  dispose() { this.clearPrefetch(); this.#disposed = true; this.#prepareGeneration++; this.#preparing = null; this.#engine.dispose?.() }
}
