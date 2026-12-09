/** Rebuild the stored-memory index with an isolated Rust WASM instance. */
import { readFileSync } from 'node:fs'
import { normalizeTokenText } from './tokenize.js'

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
  if (version !== 2 || documents !== slots.length) throw new Error('invalid lexical index layout')
  const termNames = decoder.decode(new Uint8Array(buffer, namesAt, namesSize)).split('\0')
  if (termNames.pop() !== '' || termNames.length !== terms) throw new Error('invalid lexical index dictionary')
  const u32 = (offset, size) => new Uint32Array(buffer, offset, size)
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
      // Preserve the document table's original u16 limit on legacy records.
      freqs: copyUnsigned(u32(docFreqsAt, entries), Math.min(maxFrequency, 0xffff)),
    },
    postings: {
      offsets: postOffsets.slice(),
      slots: copyUnsigned(u32(postSlotsAt, entries), documents - 1),
      freqs: copyUnsigned(u32(postFreqsAt, entries), maxFrequency),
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
