/** Session diagnostics: no record, session or file identifiers leave this module. */
import { isValidProjectKey } from './paths.js'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { selectionReceipts } from './recall-journal.js'
import { verifySelectionBatch } from './recall-selection.js'
import { readReceiptPassage } from './source-passages.js'

const CODES = new Set(['index-rebuilt', 'cache-rebuilt', 'rust-fallback', 'semantic-restored',
  'lexical-restored', 'injection-restored', 'obsidian-restored', 'storage-restored',
  'local-replay', 'local-write', 'json-repaired', 'partial-saved', 'receipt-saved', 'replacement-restored'])
const KEEP = 24
const positive = n => Number.isSafeInteger(n) && n > 0
const displayState = (state, at, now) => state !== 'requested' ? state :
  positive(at) && at <= now && now - at < 15 * 60_000 ? 'pending' : 'unknown'

export function recoveryEvents(rows) {
  return Array.isArray(rows) ? rows.slice(0, KEEP).flatMap(row =>
    CODES.has(row?.code) && positive(row.count) && positive(row.at) && row.at <= 8.64e15
      ? [{ code:row.code, count:row.count, at:row.at }] : []) : []
}

export function createRecoveryLog(clock = Date.now) {
  const rows = []
  function add(code, count = 1) {
    if (!CODES.has(code) || !positive(count)) return
    const at = clock()
    const last = rows[0]
    if (last?.code === code && at >= last.at && at - last.at < 60_000) {
      last.count += count
      last.at = at
    } else {
      rows.unshift({ code, count, at })
      if (rows.length > KEEP) rows.pop()
    }
  }
  return { add, snapshot: () => recoveryEvents(rows) }
}

// Track only outstanding batches. A recent reservation may belong to another
// live process. Expiration affects the display only, never permission to resend.
export class ReceiptReview {
  #open = new Map()
  #revision = 0
  #clock
  constructor(rows = [], clock = Date.now) {
    this.#clock = clock
    for (const row of rows) this.observe(row)
  }

  observe(row) {
    this.#revision++
    const state = ['unknown', 'requested', 'failed'].includes(row.callState) ? row.callState :
      row.callState === 'completed' && ['partial','failed'].includes(row.state) ? row.state : null
    if (!state) { this.#open.delete(row.id); return }
    this.#open.set(row.id, { state, at:row.requestedAt, unreadable:row.unreadable === true,
      refs:state === 'partial' && Array.isArray(row.selectionRefs) ? row.selectionRefs.length : 0 })
  }

  summary() {
    const totals = { unknown:0, partial:0, failed:0, pending:0, references:0, unreadable:0 }
    const now = this.#clock()
    for (const {state, at, refs, unreadable} of this.#open.values()) {
      totals[displayState(state, at, now)]++
      totals.references += refs
      if (unreadable) totals.unreadable++
    }
    return totals
  }

  // This is a proof check only. It neither applies evidence to a different
  // turn nor changes the receipt, the call ledger or the underlying memories.
  async inspect(store, eligible, unchanged = () => true) {
    const now = this.#clock(), revision = this.#revision
    let verified = 0, scanned = 0
    const distinct = new Set()
    const fresh = new ReceiptReview([], this.#clock), details = []
    for (const row of selectionReceipts(store.root, null, { strict:true })) {
      if (++scanned % 32 === 0) await yieldToHost()
      if (revision !== this.#revision) throw new Error('receipt ledger changed')
      fresh.observe(row)
      const open = fresh.#open.get(row.id)
      if (!open) continue
      const state = displayState(open.state,open.at,now)
      if (state === 'pending') continue
      const detail = {state, at:positive(open.at) && open.at <= now ? open.at : null,
        slots:positive(row.slotCount) ? row.slotCount : null, unreadable:open.unreadable,
        verified:0, unverified:open.refs}
      details.push(detail)
      if (state !== 'partial' || !open.refs || !Array.isArray(row.candidateRefs)) continue
      const length = detail.slots ?? (row.slotCount === undefined ? 16 : 0)
      const candidates = new Map()
      for (const ref of row.selectionRefs) {
        if (typeof ref?.id !== 'string' || !positive(ref.revision)) continue
        if (!(ref.scope === 'global' && ref.projectKey === null ||
              ref.scope === 'project' && isValidProjectKey(ref.projectKey))) continue
        if (candidates.has(ref.id)) continue
        const record = ref.id.startsWith('source:')
          ? ref.scope === 'project' && ref.revision === 1 && readReceiptPassage(store.root, ref.id, ref.projectKey, now)
          : store.find(ref.id, [{scope:ref.scope, projectKey:ref.projectKey}])
        if (record?.revision !== ref.revision || !eligible(record, ref.projectKey, {kind:'current',at:now}, now, store.root)) continue
        candidates.set(record.id, {record})
      }
      const proof = verifySelectionBatch(row, {length}, candidates).selections
      detail.verified = proof.length
      detail.unverified -= proof.length
      verified += proof.length
      for (const match of proof) distinct.add(match.id)
    }
    if (revision !== this.#revision || !unchanged()) throw new Error('receipt ledger or memory changed')
    this.#open = fresh.#open
    this.#revision++
    const totals = this.summary()
    details.sort((a,b) => (b.at ?? 0) - (a.at ?? 0))
    return { ...totals, verified, distinct:distinct.size, unverified:totals.references - verified,
      details:details.slice(0,100) }
  }
}
