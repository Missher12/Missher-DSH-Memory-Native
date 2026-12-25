/**
 * In-memory BM25 index over memory records.
 *
 * The index is derived data: it is rebuilt from the JSONL authority at startup
 * and updated in place on every append. Documents are `content + tags`; the
 * tokenizer expands CJK runs to unigrams+bigrams, so 2-character Chinese queries
 * match. Filtering (scope/status/kind/validity) happens before scoring.
 *
 * The hot path uses compact numeric term slots, per-document typed arrays and
 * postings instead of one `Map<string, freq>` per document. The JSONL store is
 * still the only authority; this structure is always disposable/rebuildable.
 *
 * @module dsh-memory/host/search
 */

import { queryTerms, tokenize } from './tokenize.js'
import { hotRecord } from './cache-records.js'
import { tryLexicalRebuild, scorePacked } from './lexical-rebuild.js'

const topicOf = record => typeof record.topic === 'string' && record.topic.trim() !== '' ? record.topic : '__none__'
const K1 = 1.2
const B = 0.75
const MIN_WASM_RECORDS = 512
const isPackedUnsigned = values => values instanceof Uint8Array || values instanceof Uint16Array || values instanceof Uint32Array

function indexText(record) {
  if (record === null || typeof record !== 'object' || typeof record.id !== 'string') return null
  return `${record.content ?? ''} ${Array.isArray(record.tags) ? record.tags.join(' ') : ''} ${record.topic ?? ''}`
}

export class MemoryIndex {
  #slots = []
  #recordAt = null
  #hotAt = null
  #hotSlots = []
  #lengths = []
  #docTerms = []
  #docFreqs = []
  #wideFrequencies = false
  #slotById = new Map()
  #termIds = new Map()
  #termNames = []
  #df = []
  #postings = new Map()
  #rankings = new Map()
  #packedDocs = null
  #packedPostings = null
  #encodeTerm = null
  #totalLength = 0
  #stalePostings = 0
  #accelerateRebuild
  #rebuildBackend = null
  #beforeSearch

  constructor({ accelerateRebuild = false, beforeSearch = null } = {}) {
    this.#accelerateRebuild = accelerateRebuild
    this.#beforeSearch = beforeSearch
  }

  get size() {
    return this.#slotById.size
  }

  /** Full audit is for idle time or an explicit health check, never per lookup. */
  matchesEntry(id, value, resolve) {
    const slot = this.#slotById.get(id)
    if (slot === undefined) return false
    const stored = this.#slots[slot]
    if (stored === value && (typeof value !== 'number' || resolve === this.#recordAt)) return true
    const record = typeof value === 'number' ? resolve(value) : value
    const indexed = this.#record(stored)
    if (!record || !indexed || record.id !== id || indexed.id !== id) return false
    if (record === indexed) return true
    return indexed.scope === record.scope && indexed.projectKey === record.projectKey &&
      indexed.revision === record.revision && indexed.status === record.status && indexed.contentHash === record.contentHash &&
      indexed.validFrom === record.validFrom && indexed.validTo === record.validTo && indexed.kind === record.kind &&
      indexed.content === record.content && indexed.topic === record.topic && JSON.stringify(indexed.tags) === JSON.stringify(record.tags)
  }

  matchesRecords(records) {
    return this.size === records.length && records.every(row => this.matchesEntry(row.id, row))
  }

  get rebuildBackend() {
    return this.#rebuildBackend
  }

  /** Replace the whole index with the given records. */
  rebuild(records) {
    this.#invalidateRanks()
    this.#rebuildBackend = 'javascript'
    if (this.#accelerateRebuild && this.#encodeTerm === null && Array.isArray(records) && records.length >= MIN_WASM_RECORDS) {
      const packed = tryLexicalRebuild(records, indexText)
      if (packed !== null) {
        this.restore(packed)
        this.#rebuildBackend = 'rust-wasm'
        return this
      }
    }
    this.#recordAt = this.#hotAt = null
    this.#slots = []
    this.#hotSlots = []
    this.#lengths = []
    this.#docTerms = []
    this.#docFreqs = []
    this.#wideFrequencies = false
    this.#slotById.clear()
    this.#termIds.clear()
    this.#termNames = []
    this.#df = []
    this.#postings.clear()
    this.#packedDocs = null
    this.#packedPostings = null
    this.#totalLength = 0
    this.#stalePostings = 0
    for (const record of records) this.#add(record)
    return this
  }

  /** Compact, disposable representation of the already-built index. */
  snapshot() {
    const docOffsets = new Uint32Array(this.#slots.length + 1)
    for (let i = 0; i < this.#slots.length; i += 1) docOffsets[i + 1] = docOffsets[i] + (this.#termsFor(i)?.length ?? 0)
    const docTerms = new Int32Array(docOffsets.at(-1))
    const docFreqs = this.#wideFrequencies ? new Uint32Array(docTerms.length) : new Uint16Array(docTerms.length)
    for (let i = 0; i < this.#slots.length; i += 1) {
      const terms = this.#termsFor(i), freqs = this.#freqsFor(i)
      if (terms !== undefined && freqs !== undefined) {
        docTerms.set(terms, docOffsets[i])
        docFreqs.set(freqs, docOffsets[i])
      }
    }
    const offsets = new Uint32Array(this.#termNames.length + 1)
    for (let i = 0; i < this.#termNames.length; i += 1) {
      const packed = this.#packedPostings
      const base = packed !== null && i + 1 < packed.offsets.length ? packed.offsets[i + 1] - packed.offsets[i] : 0
      offsets[i + 1] = offsets[i] + base + (this.#postings.get(i)?.slots.length ?? 0)
    }
    const slots = new Uint32Array(offsets.at(-1)), freqs = new Uint32Array(slots.length)
    for (let i = 0; i < this.#termNames.length; i += 1) {
      let at = offsets[i]
      const packed = this.#packedPostings
      if (packed !== null && i + 1 < packed.offsets.length) {
        const start = packed.offsets[i], end = packed.offsets[i + 1]
        slots.set(packed.slots.subarray(start, end), at)
        freqs.set(packed.freqs.subarray(start, end), at)
        at += end - start
      }
      const extra = this.#postings.get(i)
      if (extra !== undefined) { slots.set(extra.slots, at); freqs.set(extra.freqs, at) }
    }
    return this.#snapshot({ offsets: docOffsets, terms: docTerms, freqs: docFreqs }, { offsets, slots, freqs })
  }

  /** Read directly from packed tables during synchronous cache serialization. */
  cacheSnapshot() {
    if (this.#packedDocs !== null && this.#packedPostings !== null &&
        this.#docTerms.length === 0 && this.#stalePostings === 0) {
      return this.#snapshot(this.#packedDocs, this.#packedPostings)
    }
    return this.snapshot()
  }

  #snapshot(docs, postings) {
    return { slots: this.#recordAt ? this.#slots.map(slot => this.#record(slot)) : this.#slots, lengths: this.#lengths, slotById: this.#slotById,
      termIds: this.#termIds, termNames: this.#termNames, df: this.#df, totalLength: this.#totalLength, docs, postings }
  }

  /** Restore only data produced by snapshot(); callers validate its authority. */
  restore(data) {
    this.#invalidateRanks()
    if (!data || !Array.isArray(data.slots) || !Array.isArray(data.lengths) ||
      !(data.slotById instanceof Map) || !(data.termIds instanceof Map) ||
      !Array.isArray(data.termNames) || !Array.isArray(data.df) ||
      !(data.docs?.offsets instanceof Uint32Array) || !(data.docs?.terms instanceof Int32Array) ||
      !isPackedUnsigned(data.docs?.freqs) || !(data.postings?.offsets instanceof Uint32Array) ||
      !isPackedUnsigned(data.postings?.slots) || !isPackedUnsigned(data.postings?.freqs) ||
      data.docs.offsets.length !== data.slots.length + 1 || data.postings.offsets.length !== data.termNames.length + 1 ||
      data.docs.terms.length !== data.docs.freqs.length || data.postings.slots.length !== data.postings.freqs.length ||
      data.docs.offsets.at(-1) !== data.docs.terms.length || data.postings.offsets.at(-1) !== data.postings.slots.length) {
      throw new Error('invalid derived index')
    }
    // Previous caches could wrap frequencies only on the document side.
    // Rebuild from the authority before exposing contradictory scores.
    const wide = data.docs.freqs instanceof Uint32Array
    if (!wide && data.postings.freqs instanceof Uint32Array && data.postings.freqs.some(n => n > 0xffff)) {
      throw new Error('truncated document frequencies in derived index')
    }
    this.#wideFrequencies = wide
    this.#slots = data.slots
    this.#recordAt = data.recordAt ?? null
    this.#hotAt = data.hotAt ?? null
    this.#hotSlots = this.#recordAt ? data.slots.slice() : data.slots.map(hotRecord)
    this.#encodeTerm = data.encodeTerm ?? null
    this.#lengths = data.lengths
    this.#slotById = data.slotById
    this.#termIds = data.termIds
    this.#termNames = data.termNames
    this.#df = data.df
    this.#totalLength = data.totalLength
    this.#packedDocs = data.docs
    this.#packedPostings = data.postings
    this.#docTerms = []
    this.#docFreqs = []
    this.#postings.clear()
    this.#stalePostings = 0
    return this
  }

  #record(slot) { return typeof slot === 'number' ? this.#recordAt(slot) : slot }

  #termsFor(slot) {
    const terms = this.#docTerms[slot]
    if (terms !== undefined) return terms
    const packed = this.#packedDocs
    if (packed === null || slot + 1 >= packed.offsets.length || this.#slots[slot] === null) return undefined
    return packed.terms.subarray(packed.offsets[slot], packed.offsets[slot + 1])
  }

  #freqsFor(slot) {
    const freqs = this.#docFreqs[slot]
    if (freqs !== undefined) return freqs
    const packed = this.#packedDocs
    if (packed === null || slot + 1 >= packed.offsets.length || this.#slots[slot] === null) return undefined
    return packed.freqs.subarray(packed.offsets[slot], packed.offsets[slot + 1])
  }

  // A refreshed file can change eligibility, provenance or the quoted flag
  // without changing its revision. Always rebind the live object. Only the
  // text, tag sequence and topic contribute to the BM25 document.
  revise(record) {
    const slot = this.#slotById.get(record.id)
    if (slot === undefined || this.#encodeTerm) return this.upsert(record)
    const old = this.#record(this.#slots[slot])
    const tags = old.tags, next = record.tags
    if (old.content !== record.content || old.topic !== record.topic ||
        (tags !== next && (!Array.isArray(tags) || !Array.isArray(next) ||
          tags.length !== next.length || tags.some((v,i) => v !== next[i])))) return this.upsert(record)
    this.#invalidateRanks()
    this.#slots[slot] = record
    this.#hotSlots[slot] = hotRecord(record)
    return this
  }

  /** Add or replace one record. */
  upsert(record) {
    this.#invalidateRanks()
    if (record === null || typeof record !== 'object' || typeof record.id !== 'string') return
    this.remove(record.id)
    this.#add(record)
    this.#maybeCompact()
    return this
  }

  #add(record) {
    const text = indexText(record)
    if (text === null) return this
    const tokens = tokenize(text)
    const frequencies = new Map()
    for (const token of tokens) {
      const term = this.#encodeTerm ? this.#encodeTerm(token) : token
      frequencies.set(term, (frequencies.get(term) ?? 0) + 1)
    }
    const slot = this.#slots.length
    this.#slots.push(record)
    this.#hotSlots.push(hotRecord(record))
    this.#lengths.push(tokens.length)
    this.#slotById.set(record.id, slot)
    this.#totalLength += tokens.length

    const termIds = new Int32Array(frequencies.size)
    let termFreqs = new Uint16Array(frequencies.size)
    let index = 0
    for (const [term, frequency] of frequencies) {
      let termId = this.#termIds.get(term)
      if (termId === undefined) {
        termId = this.#termNames.length
        this.#termIds.set(term, termId)
        this.#termNames.push(term)
        this.#df.push(0)
      }
      termIds[index] = termId
      if (frequency > 0xffff && !(termFreqs instanceof Uint32Array)) {
        termFreqs = new Uint32Array(termFreqs)
        this.#wideFrequencies = true
      }
      termFreqs[index] = frequency
      index += 1
      this.#df[termId] = (this.#df[termId] ?? 0) + 1
      let posting = this.#postings.get(termId)
      if (posting === undefined) {
        posting = { slots: [], freqs: [] }
        this.#postings.set(termId, posting)
      }
      posting.slots.push(slot)
      posting.freqs.push(frequency)
    }
    this.#docTerms[slot] = termIds
    this.#docFreqs[slot] = termFreqs
    return this
  }

  /** Reclaim historical slots/dictionary entries once churn outgrows live data. */
  #maybeCompact() {
    // Restored original-passage rows contain references. Compaction must not
    // retokenize those rows as though they contained the source text.
    if (this.#encodeTerm || this.#slots.length <= this.size * 2 + 64) return
    const live = this.#slots.filter((entry) => entry !== null).map(entry => this.#record(entry))
    this.rebuild(live)
  }

  /** idf of a term in the current index, or null when it is absent. */
  idfOf(term) {
    const termId = this.#termIds.get(this.#encodeTerm ? this.#encodeTerm(term) : term)
    if (termId === undefined) return null
    const docFrequency = this.#df[termId] ?? 0
    if (docFrequency === 0) return null
    const total = this.size
    return Math.log(1 + (total - docFrequency + 0.5) / (docFrequency + 0.5))
  }

  /** Remove one record from the index. */
  remove(id) {
    const slot = this.#slotById.get(id)
    if (slot === undefined) return false
    this.#invalidateRanks()
    this.#slotById.delete(id)
    const record = this.#record(this.#slots[slot])
    const termIds = this.#termsFor(slot)
    this.#slots[slot] = null
    this.#hotSlots[slot] = null
    this.#totalLength -= this.#lengths[slot] ?? 0
    this.#lengths[slot] = 0
    if (termIds !== undefined) {
      for (const termId of termIds) {
        const next = (this.#df[termId] ?? 1) - 1
        this.#df[termId] = next < 0 ? 0 : next
      }
    }
    this.#docTerms[slot] = undefined
    this.#docFreqs[slot] = undefined
    this.#stalePostings += 1
    if (this.#stalePostings > 2048) this.#rebuildPostings()
    this.#maybeCompact()
    return record !== undefined
  }

  // Removing stale slots must not demote an accelerated index to JS-only
  // scoring. Reuse live document frequencies and preserve the encounter
  // order of both the original table and subsequent revisions.
  #compactPackedPostings() {
    const docs = this.#packedDocs
    const offsets = new Uint32Array(this.#df.length + 1)
    for (let i = 0; i < this.#df.length; i++) offsets[i + 1] = offsets[i] + this.#df[i]
    const cursor = offsets.slice(0, -1)
    const count = offsets.at(-1)
    const slots = this.#slots.length <= 65536 ? new Uint16Array(count) : new Uint32Array(count)
    const freqs = this.#wideFrequencies ? new Uint32Array(count) : new Uint16Array(count)
    const base = docs.offsets.length - 1
    for (let slot = 0; slot < this.#slots.length; slot++) {
      if (this.#slots[slot] === null) continue
      const terms = slot < base ? docs.terms : this.#docTerms[slot]
      const values = slot < base ? docs.freqs : this.#docFreqs[slot]
      const end = slot < base ? docs.offsets[slot + 1] : terms.length
      for (let j = slot < base ? docs.offsets[slot] : 0; j < end; j++) {
        const at = cursor[terms[j]]++
        // A legacy frequency that wrapped to zero needs the JS scorer.
        if (values[j] === 0) return null
        slots[at] = slot
        freqs[at] = values[j]
      }
    }
    return { offsets, slots, freqs }
  }

  #rebuildPostings() {
    if (this.#accelerateRebuild && this.#packedPostings && !this.#encodeTerm) {
      const packed = this.#compactPackedPostings()
      if (packed) {
        this.#packedPostings = packed
        this.#postings.clear()
        this.#stalePostings = 0
        return
      }
    }
    this.#postings.clear()
    this.#packedPostings = null
    for (let slot = 0; slot < this.#slots.length; slot += 1) {
      if (this.#slots[slot] === null) continue
      const termIds = this.#termsFor(slot)
      const termFreqs = this.#freqsFor(slot)
      if (termIds === undefined || termFreqs === undefined) continue
      for (let index = 0; index < termIds.length; index += 1) {
        const termId = termIds[index]
        let posting = this.#postings.get(termId)
        if (posting === undefined) {
          posting = { slots: [], freqs: [] }
          this.#postings.set(termId, posting)
        }
        posting.slots.push(slot)
        posting.freqs.push(termFreqs[index])
      }
    }
    this.#stalePostings = 0
  }

  /** Drop everything; the caller rebuilds from the authority. */
  clear() {
    this.rebuild([])
  }

  #termData(terms) {
    const data = []
    for (const term of terms) {
      const termId = this.#termIds.get(this.#encodeTerm ? this.#encodeTerm(term) : term)
      if (termId === undefined) continue
      const docFrequency = this.#df[termId] ?? 0
      if (docFrequency === 0) continue
      data.push({
        term,
        termId,
        idf: Math.log(1 + (this.size - docFrequency + 0.5) / (docFrequency + 0.5)),
        posting: this.#postings.get(termId),
      })
    }
    return data
  }

  #frequencyOf(slot, termId) {
    const ids = this.#termsFor(slot)
    if (ids === undefined) return undefined
    for (let index = 0; index < ids.length; index += 1) {
      if (ids[index] === termId) return this.#freqsFor(slot)[index]
    }
    return undefined
  }

  #compare(left, right) {
    if (left.score !== right.score) return left.score > right.score ? 1 : -1
    if ((left.updatedAt ?? 0) !== (right.updatedAt ?? 0)) return (left.updatedAt ?? 0) > (right.updatedAt ?? 0) ? 1 : -1
    if (left.id === right.id) return 0
    return left.id < right.id ? 1 : -1
  }

  #hitsFromHeap(heap, termData, offset, limit) {
    heap.sort((left, right) => this.#compare(right, left))
    const selected = Number.isInteger(offset) && offset > 0 ? heap.slice(offset, offset + limit) : heap.slice(0, limit)
    const hits = []
    for (const entry of selected) {
      const slot = entry.slot
      const record = this.#record(this.#slots[slot])
      if (record === null) continue
      const matched = []
      const termScores = []
      for (const item of termData) {
        const frequency = this.#frequencyOf(slot, item.termId)
        if (frequency === undefined) continue
        matched.push(item.term)
        const denominator = frequency + K1 * (1 - B + (B * (this.#lengths[slot] ?? 0)) / (this.#averageLength() || 1))
        termScores.push({
          term: item.term,
          idf: item.idf,
          value: item.idf * ((frequency * (K1 + 1)) / denominator),
        })
      }
      hits.push({ record, score: entry.score, matched, termScores })
    }
    return hits
  }

  #averageLength() {
    return this.size > 0 ? this.#totalLength / this.size : 1
  }

  /**
   * Score records for one query.
   * An optional acceptRanked callback can check live authority just before a
   * candidate would enter the result set.
   * @param {string} query
   * @param {{ statuses?: string[], scopes?: string[], projectKey?: string | null, kinds?: string[], topic?: string, now?: number, limit?: number, offset?: number, exactProbe?: boolean, eligible?: (record: object) => boolean, acceptRanked?: (record: object) => boolean }} [options]
   * @returns {Array<{ record: object, score: number, matched: string[], termScores: Array<{term:string,idf:number,value:number}> }>}
   */
  search(query, options = {}) {
    return this.#searchPage(query, options, options.acceptRanked ?? null, false).hits
  }

  /**
   * Filter/count all matches but allocate hit objects only for the requested
   * page. Used by the panel list so total/kind/topic counts do not require
   * materialising 50k hit explanations.
   *
   * @param {string} query
   * @param {object} options
   * @returns {{ total: number, hits: object[], kindCounts: Record<string, number>, topicCounts: Record<string, number> }}
   */
  searchPage(query, options = {}) {
    return this.#searchPage(query, options, null, true)
  }

  #queryMetrics = { rustScores:0, rustRanks:0, fallbacks:0 }
  #rankDates = null
  get queryMetrics() { return { ...this.#queryMetrics } }

  #invalidateRanks() {
    this.#rankings.clear()
    this.#rankDates = null
  }

  #metadata(slot) {
    const row = this.#hotSlots[slot]
    return typeof row === 'number' ? (this.#hotSlots[slot] = this.#hotAt(row)) : row
  }

  #scoreJS(termData, averageLength) {
    const scores = new Float64Array(this.#slots.length)
    const touched = []
    for (const item of termData) {
      const scorePosting = (slots, freqs, start, end) => {
        for (let index = start; index < end; index += 1) {
          const slot = slots[index]
          if (this.#slots[slot] === null) continue
          const frequency = freqs[index]
          const length = this.#lengths[slot] ?? 0
          const denominator = frequency + K1 * (1 - B + (B * length) / averageLength)
          const value = item.idf * ((frequency * (K1 + 1)) / denominator)
          if (scores[slot] === 0) touched.push(slot)
          scores[slot] += value
        }
      }
      const packed = this.#packedPostings
      if (packed !== null && item.termId + 1 < packed.offsets.length) {
        scorePosting(packed.slots, packed.freqs, packed.offsets[item.termId], packed.offsets[item.termId + 1])
      }
      if (item.posting !== undefined) scorePosting(item.posting.slots, item.posting.freqs, 0, item.posting.slots.length)
    }
    return {scores, touched}
  }

  #searchPage(query, options, acceptRanked, facets) {
    if (typeof query === 'string' && query.trim() === '') {
      return { total: 0, hits: [], kindCounts: {}, topicCounts: {} }
    }
    this.#beforeSearch?.()
    const terms = queryTerms(query)
    if (terms.length === 0 || this.size === 0) {
      return { total: 0, hits: [], kindCounts: {}, topicCounts: {} }
    }
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 40
    const offset = Number.isInteger(options.offset) && options.offset > 0 ? options.offset : 0
    const statuses = new Set(options.statuses ?? ['active'])
    const singleStatus = statuses.size === 1 ? statuses.values().next().value : undefined
    const scopes = new Set(options.scopes ?? ['project', 'global'])
    const kinds = options.kinds === undefined || options.kinds === null ? null : new Set(options.kinds)
    const topic = typeof options.topic === 'string' && options.topic !== '' ? options.topic : null
    const now = typeof options.now === 'number' ? options.now : Date.now()
    const eligible = typeof options.eligible === 'function' ? options.eligible : null
    let termData = this.#termData(terms)
    // Only for a required literal where the caller validates the whole
    // name. Every match contains the rarest token. Avoid hydrating thousands
    // of records just because they share one common character with it.
    if (options.exactProbe && acceptRanked) {
      if (termData.length !== terms.length) termData = []
      else if (termData.length > 1) termData = [termData.reduce((best, t) => t.idf > best.idf ? t : best)]
    }
    if (termData.length === 0) return { total: 0, hits: [], kindCounts: {}, topicCounts: {} }

    // Remember only slot rankings, never input text, permissions or rendered
    // messages. Dynamic predicates must run even if their function is unchanged.
    const cacheable = !eligible && !acceptRanked && !this.#encodeTerm && Number.isFinite(now) &&
      termData.length <= 64 && offset + limit <= 256
    const key = cacheable ? JSON.stringify([termData.map(t => t.termId), [...statuses], [...scopes],
      options.projectKey, kinds && [...kinds], topic, options.includeExpired === true, offset, limit, facets]) : null
    const prior = key && this.#rankings.get(key)
    if (prior && now >= prior.at && now < prior.until) {
      return { total:prior.total, kindCounts:{...prior.kindCounts}, topicCounts:{...prior.topicCounts},
        hits:this.#hitsFromHeap(prior.heap,termData,offset,limit) }
    }

    let until = Infinity
    const visible = record => {
      if (record === null) return false
      if (singleStatus !== undefined ? record.status !== singleStatus : !statuses.has(record.status)) return false
      if (!scopes.has(record.scope)) return false
      if (record.scope === 'project' && options.projectKey != null && record.projectKey !== options.projectKey) return false
      if (record.validFrom != null && record.validFrom > now) {
        until = Math.min(until,record.validFrom)
        return false
      }
      if (options.includeExpired !== true && record.validTo != null) {
        if (record.validTo <= now) return false
        until = Math.min(until,record.validTo)
      }
      return true
    }
    // Only cache stable metadata. An authority/caller predicate always
    // runs live and in the same encounter order as the JS reference.
    const rank = key ? (times, matches) => {
      const scopeKey = JSON.stringify([[...statuses], [...scopes], options.projectKey, options.includeExpired === true,
        kinds && [...kinds], topic, facets])
      let rows = this.#rankDates
      if (rows?.key === scopeKey && now >= rows.at && now < rows.until) {
        times.set(rows.values)
        until = rows.until
      } else {
        const groups = facets ? new FacetIndex(times.length) : null
        const scratch = {}
        times.fill(NaN)
        for (let i = 0; i < times.length; i++) {
          const entry = this.#hotSlots[i]
          const record = typeof entry === 'number' ? this.#hotAt(entry, scratch) : entry
          if (!visible(record)) continue
          if (groups) groups.kind(i, record.kind)
          if (kinds && !kinds.has(record.kind)) continue
          if (facets || topic !== null) {
            const name = topicOf(record)
            if (groups) groups.topic(i, name)
            if (topic !== null && name !== topic) continue
          }
          const date = record.updatedAt ?? 0
          if (!Number.isFinite(date)) return null
          times[i] = date
        }
        groups?.seal()
        this.#rankDates = rows = { key:scopeKey, at:now, values:times.slice(), until, groups }
      }
      const counts = rows.groups?.count(matches, times) ?? { kindCounts:{}, topicCounts:Object.create(null), total:0 }
      return { limit:offset + limit, ...counts }
    } : null
    const averageLength = this.#averageLength() || 1
    const native = this.#accelerateRebuild && this.#packedPostings && !this.#encodeTerm
      ? scorePacked(termData, this.#packedPostings, this.#lengths, averageLength, this.#queryMetrics, rank) : null
    const {scores, touched} = native ?? this.#scoreJS(termData, averageLength)
    const heap = []
    const heapSize = offset + limit
    const worse = (left, right) => this.#compare(left, right) < 0
    const siftUp = (index) => {
      while (index > 0) {
        const parent = (index - 1) >> 1
        if (!worse(heap[index], heap[parent])) break
        ;[heap[index], heap[parent]] = [heap[parent], heap[index]]
        index = parent
      }
    }
    const siftDown = (index) => {
      for (;;) {
        const left = index * 2 + 1
        const right = left + 1
        let smallest = index
        if (left < heap.length && worse(heap[left], heap[smallest])) smallest = left
        if (right < heap.length && worse(heap[right], heap[smallest])) smallest = right
        if (smallest === index) break
        ;[heap[index], heap[smallest]] = [heap[smallest], heap[index]]
        index = smallest
      }
    }

    const ranked = native?.ranked
    const kindCounts = ranked?.kindCounts ?? {}
    const topicCounts = ranked?.topicCounts ?? Object.create(null)
    let total = ranked?.total ?? 0
    // A full result heap only gets better. A strictly lower score cannot
    // enter it, even when every later record is rejected. The panel needs
    // all counts and an eligible callback may observe every candidate.
    const skipBelow = !facets && !eligible && !ranked
    for (let pos = 0; pos < touched.length; pos++) {
      const slot = touched[pos]
      const score = ranked?.compactScores ? scores[pos] : scores[slot]
      if (skipBelow && heap.length >= heapSize && score < heap[0].score) continue
      const record = this.#metadata(slot)
      if (!visible(record)) continue
      if (eligible && !eligible(record)) continue
      if (!ranked && facets && Object.hasOwn(MEMORY_KINDS, record.kind)) kindCounts[record.kind] = (kindCounts[record.kind] ?? 0) + 1
      if (kinds !== null && !kinds.has(record.kind)) continue
      if (facets || topic !== null) {
        const recordTopic = topicOf(record)
        if (!ranked && facets) topicCounts[recordTopic] = (topicCounts[recordTopic] ?? 0) + 1
        if (topic !== null && recordTopic !== topic) continue
      }
      if (!ranked || !facets) total += 1
      if (score <= 0) continue
      if (heap.length >= heapSize) {
        const worst = heap[0]
        if (score < worst.score) continue
        if (score === worst.score) {
          const updated = record.updatedAt ?? 0
          if (updated < worst.updatedAt || (updated === worst.updatedAt && record.id >= worst.id)) continue
        }
      }
      if (acceptRanked !== null && !acceptRanked(this.#record(this.#slots[slot]))) continue
      const entry = { slot, score, updatedAt: record.updatedAt ?? 0, id: record.id }
      if (heap.length < heapSize) {
        heap.push(entry)
        siftUp(heap.length - 1)
      } else {
        heap[0] = entry
        siftDown(0)
      }
    }

    const pageOffset = Math.min(offset, total)
    const hits = this.#hitsFromHeap(heap, termData, pageOffset, limit)
    if (key && (!facets || Object.keys(topicCounts).length <= 256)) {
      if (this.#rankings.size >= 16) this.#rankings.delete(this.#rankings.keys().next().value)
      this.#rankings.set(key, {at:now,until,heap,total,kindCounts,topicCounts})
    }
    return { total, hits, kindCounts:{...kindCounts}, topicCounts:{...topicCounts} }
  }
}

/** Kind keys used by the panel; kept local to avoid a records.js dependency. */
const MEMORY_KINDS = Object.freeze({ preference: true, fact: true, decision: true, episode: true })


// A dense query can touch the same tens of thousands of labels repeatedly.
// Intern them once for the visibility window. Count by integer ID, still
// returning keys in the original order of first occurrence for each query.
class FacetIndex {
  constructor(n) {
    this.kinds = new Uint8Array(n)
    this.topics = new Uint32Array(n)
    this.labels = [null]
    this.ids = new Map()
  }

  kind(slot, value) {
    if (Object.hasOwn(MEMORY_KINDS, value)) this.kinds[slot] = KIND_IDS[value]
  }

  topic(slot, value) {
    let id = this.ids.get(value)
    if (id === undefined) {
      id = this.labels.length
      this.labels.push(value)
      this.ids.set(value, id)
    }
    this.topics[slot] = id
  }

  seal() { this.ids = null }

  count(matches, times) {
    const kc = new Uint32Array(KIND_NAMES.length), tc = new Uint32Array(this.labels.length)
    const kinds = [], topics = []
    let total = 0
    for (let i = 0; i < matches.length; i++) {
      const slot = matches[i], k = this.kinds[slot], name = this.topics[slot]
      if (k && ++kc[k] === 1) kinds.push(k)
      if (name && ++tc[name] === 1) topics.push(name)
      if (!Number.isNaN(times[slot])) total++
    }
    const kindCounts = {}, topicCounts = Object.create(null)
    for (const k of kinds) kindCounts[KIND_NAMES[k]] = kc[k]
    for (const id of topics) topicCounts[this.labels[id]] = tc[id]
    return { kindCounts, topicCounts, total }
  }
}
const KIND_NAMES = [null, ...Object.keys(MEMORY_KINDS)]
const KIND_IDS = Object.fromEntries(KIND_NAMES.map((key,i) => [key,i]))
