/** Rebuild the stored-memory index with an isolated Rust WASM instance. */
import { readFileSync } from 'node:fs'
const normalizeTokenText=t=>String(t??'').normalize('NFKC').toLowerCase()

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
let module

function loadModule() {
  if (module === undefined) {
    try {
      const compiled = new WebAssembly.Module(readFileSync(new URL('./lexical-rebuild.wasm', import.meta.url)))
      module = WebAssembly.Module.imports(compiled).length === 0 ? compiled : null
    } catch {
      module = null
    }
  }
  return module
}

function copyUnsigned(source, maximum) {
  if (maximum <= 0xff) return new Uint8Array(source)
  if (maximum <= 0xffff) return new Uint16Array(source)
  return source.slice()
}

function readSnapshot(wasm, slots, slotById) {
  const result = wasm.lexical_finish()
  const buffer = wasm.memory.buffer
  const [version, documents, terms, entries, totalLength, namesAt, namesSize, lengthsAt, docOffsetsAt,
    docTermsAt, docFreqsAt, postOffsetsAt, postSlotsAt, postFreqsAt, dfAt, maxFrequency] = new Uint32Array(buffer, result, 16)
  if ((version !== 2 && version !== 3) || documents !== slots.length) throw new Error('invalid lexical index layout')
  const termNames = decoder.decode(new Uint8Array(buffer, namesAt, namesSize)).split('\0')
  if (termNames.pop() !== '' || termNames.length !== terms) throw new Error('invalid lexical index dictionary')
  const u32 = (offset, size) => new Uint32Array(buffer, offset, size)
  // v2 published all intermediate columns as u32. v3 already uses
  // the narrowest type that represents every value in the column.
  const column = (at, maximum) => {
    if (version === 2) return u32(at, entries)
    const View = maximum <= 0xff ? Uint8Array : maximum <= 0xffff ? Uint16Array : Uint32Array
    return new View(buffer, at, entries)
  }
  const docOffsets = u32(docOffsetsAt, documents + 1)
  const postOffsets = u32(postOffsetsAt, terms + 1)
  if (docOffsets[0] !== 0 || postOffsets[0] !== 0 || docOffsets.at(-1) !== entries || postOffsets.at(-1) !== entries) {
    throw new Error('invalid lexical index offsets')
  }
  const termIds = new Map()
  for (let id = 0; id < termNames.length; id += 1) termIds.set(termNames[id], id)
  return {
    slots, slotById, termNames, termIds, totalLength,
    lengths: Array.from(u32(lengthsAt, documents)),
    df: Array.from(u32(dfAt, terms)),
    docs: {
      offsets: docOffsets.slice(),
      terms: new Int32Array(buffer, docTermsAt, entries).slice(),
      freqs: copyUnsigned(column(docFreqsAt, maxFrequency), maxFrequency),
    },
    postings: {
      offsets: postOffsets.slice(),
      slots: copyUnsigned(column(postSlotsAt, documents - 1), documents - 1),
      freqs: copyUnsigned(column(postFreqsAt, maxFrequency), maxFrequency),
    },
  }
}

export function tryLexicalRebuild(records, indexText) {
  const compiled = loadModule()
  if (compiled === null) return null
  try {
    const { exports: wasm } = new WebAssembly.Instance(compiled)
    const slots = [], slotById = new Map()
    wasm.lexical_start(records.length)
    for (const record of records) {
      const text = indexText(record)
      if (text === null) continue
      const normalized = normalizeTokenText(text)
      // At most three UTF-8 bytes per UTF-16 unit, including lone surrogates.
      const capacity = normalized.length * 3
      const pointer = wasm.lexical_input(capacity)
      const { written } = encoder.encodeInto(normalized, new Uint8Array(wasm.memory.buffer, pointer, capacity))
      wasm.lexical_document(written)
      slotById.set(record.id, slots.length)
      slots.push(record)
    }
    return readSnapshot(wasm, slots, slotById)
  } catch {
    // Missing support, malformed assets and allocation traps give JS a full rebuild.
    return null
  }
}

// The scoring/sorting instance is separate from the disposable index builder.
// No live WASM views escape into JS predicates or cache snapshots.
let numeric, busy = false
function withNumbers(length, search, metrics, run, rank = false) {
  if (busy || length > 1_000_000) return null
  busy = true
  try {
    numeric ??= new WebAssembly.Instance(loadModule()).exports
    const ptr = numeric.numeric_prepare(length, search, rank)
    const memory = numeric.memory.buffer
    const [values, order, lengths, slots, freqs, times] = new Uint32Array(memory, ptr, 6)
    const u32 = at => new Uint32Array(memory, at, length)
    return run(numeric, new Float64Array(memory, values, length), u32(order),
      search && [u32(lengths), u32(slots), u32(freqs)], rank && new Float64Array(memory, times, length))
  } catch {
    numeric = undefined
    metrics.fallbacks++
    return null
  } finally { busy = false }
}

export function newestRows(rows, timeOf, metrics, limit = rows.length) {
  const take = Math.min(limit, rows.length)
  const js = () => {
    rows.sort((a,b) => timeOf(b) - timeOf(a))
    return take === rows.length ? rows : rows.slice(0, take)
  }
  if (rows.length < 512) return js()
  const sorted = withNumbers(rows.length, false, metrics, (wasm, times, order) => {
    let ordered = true
    for (let i = 0; i < rows.length; i++) {
      const time = timeOf(rows[i])
      if (!Number.isFinite(time)) return null
      times[i] = time
      if (i && time > times[i-1]) ordered = false
    }
    if (ordered) return take === rows.length ? rows : rows.slice(0, take)
    wasm.newest_first(take)
    const result = new Array(take)
    for (let i = 0; i < take; i++) result[i] = rows[order[i]]
    metrics.rustSorts++
    return result
  })
  return sorted ?? js()
}

export function scorePacked(terms, packed, lengths, average, metrics, ranking) {
  // Sparse lookups are cheaper without copying the length vector.
  let work = 0
  for (const {termId, posting} of terms) {
    if (termId+1 < packed.offsets.length) work += packed.offsets[termId+1] - packed.offsets[termId]
    work += posting?.slots.length ?? 0
  }
  if (work < Math.max(4096, lengths.length / 2)) return null
  return withNumbers(lengths.length, true, metrics, (wasm, values, order, [sizes, slots, freqs], times) => {
    sizes.set(lengths)
    let count = 0
    for (const {termId, posting, idf} of terms) {
      let n = 0
      if (termId+1 < packed.offsets.length) {
        const start = packed.offsets[termId], end = packed.offsets[termId+1]
        slots.set(packed.slots.subarray(start,end))
        freqs.set(packed.freqs.subarray(start,end))
        n = end - start
      }
      if (posting) {
        slots.set(posting.slots,n)
        freqs.set(posting.freqs,n)
        n += posting.slots.length
      }
      count = wasm.score_postings(n, idf, average)
    }
    const ranked = ranking && count >= lengths.length / 2 ? ranking(times, order.subarray(0,count)) : null
    if (ranked) {
      count = wasm.leading_slots(ranked.limit)
      metrics.rustRanks++
    }
    // Scratch is shared with reentrant queries. Copy just the selected
    // scores when the ranker returned a short frontier, including all ties.
    const touched = order.slice(0, count)
    let scores
    if (ranked && count * 4 < values.length) {
      scores = new Float64Array(count)
      for (let i = 0; i < count; i++) scores[i] = values[touched[i]]
      ranked.compactScores = true
    } else scores = values.slice()
    metrics.rustScores++
    return {scores, touched, ranked}
  }, Boolean(ranking))
}
