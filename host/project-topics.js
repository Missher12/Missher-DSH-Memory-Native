import { setImmediate as yieldToHost } from 'node:timers/promises'
import { locateSourceSentence } from './capture-evidence.js'
import { hotRecord } from './cache-records.js'
import { canReadSource, deniedSourceIds } from './capture-journal.js'
import { directQuoteRef, matchesSourceMessage } from './records.js'
import { isRecallSourceStatement, readGrantedSource } from './source-passages.js'

// Store only record identities. The source grant, original bytes and current
// authority must still agree whenever the project brief displays a quotation.
export function projectQuoteReader(store, projectKey, getDenied = () => deniedSourceIds(store.root)) {
  const originals = new Map()
  let denied
  return (record, includeMessageRefs = false) => {
    if (!record || record.scope !== 'project' || record.projectKey !== projectKey || record.status === 'deleted' ||
        record.evidenceRole !== 'user' || record.quoted) return []
    const refs = []
    for (const ref of record.sourceRefs ?? []) {
      if (!ref.sourceId || ref.role !== 'user' || ref.sourceKind !== 'user') continue
      if (denied === undefined) {
        try { denied = getDenied() } catch { denied = null }
      }
      if (!denied || denied.has(ref.sourceId) || !canReadSource(store.root, ref.sourceId)) continue
      if (!originals.has(ref.sourceId)) {
        if (originals.size >= 16) originals.delete(originals.keys().next().value)
        originals.set(ref.sourceId, readGrantedSource(store.root, ref.sourceId, projectKey))
      }
      const source = originals.get(ref.sourceId)
      if (!matchesSourceMessage(ref, source)) continue
      if (directQuoteRef(ref) && isRecallSourceStatement(ref.excerpt)) {
        const sentence = locateSourceSentence({ source, from: 0, to: source.text.length }, ref.excerpt)
        if (sentence?.from === ref.from && sentence.to === ref.to) {
          refs.push(ref)
          continue
        }
      }
      // Older capture results sometimes located only the message. Preserve its
      // verified identity without guessing offsets or repeating a stored excerpt.
      if (includeMessageRefs) refs.push({ sourceId: source.id, sessionId: source.sessionId,
        messageId: source.messageId, role: source.role, sourceKind: source.sourceKind })
    }
    return refs
  }
}

export class ProjectTopics {
  #store
  #projects = new Map()
  #dirty = true
  #unsubscribe
  constructor(store) {
    this.#store = store
    this.#unsubscribe = store.addChangeListener(({ state }) => {
      if (!state?.projectKey) return
      this.#dirty = true
      const project = this.#projects.get(state.projectKey)
      if (project) { project.rebuild = true; project.scan = null }
    })
  }

  dispose() { this.#unsubscribe(); this.#projects.clear() }

  get dirty() { return this.#dirty }

  async organize(ready) {
    this.#dirty = false
    let denied
    const getDenied = () => denied ??= deniedSourceIds(this.#store.root)
    for (const key of this.#store.listProjects()) {
      if (!ready()) { this.#dirty = true; return }
      this.#store.refreshScope('project', key)
      let state = this.#projects.get(key)
      if (!state) {
        state = { groups: new Map(), scan: null, rebuild: true }
        this.#projects.set(key, state)
      }
      if (!state.rebuild) continue
      const scan = state.scan ??= { groups: new Map(), rows: this.#store.recordsInScope('project', key) }
      while (state.rebuild) {
        const quotes = projectQuoteReader(this.#store, key, getDenied)
        const until = performance.now() + 12
        for (let i = 0; i < 32 && performance.now() <= until; i++) {
          const row = scan.rows.next()
          if (row.done) {
            state.groups = scan.groups
            state.scan = null
            state.rebuild = false
            break
          }
          const meta = hotRecord(row.value)
          if (!meta.topic || meta.status === 'deleted' || !quotes(row.value).length) continue
          if (!scan.groups.has(meta.topic)) scan.groups.set(meta.topic, new Map())
          scan.groups.get(meta.topic).set(meta.id, meta.revision)
        }
        await yieldToHost()
        if (!ready() || (state.rebuild && state.scan !== scan)) { this.#dirty = true; return }
      }
    }
  }

  *members(anchor, quotes) {
    const ids = this.#projects.get(anchor.projectKey)?.groups.get(anchor.topic)
    if (!ids || ids.size < 2 || ids.get(anchor.id) !== anchor.revision) return
    const anchorRefs = quotes(anchor)
    if (!anchorRefs.length) return
    yield { row: anchor, refs: anchorRefs }
    const scopes = [{ scope: 'project', projectKey: anchor.projectKey }]
    for (const [id, revision] of ids) {
      if (id === anchor.id) continue
      const row = this.#store.find(id, scopes)
      if (row?.topic !== anchor.topic || row.revision !== revision) continue
      const refs = quotes(row)
      if (refs.length) yield { row, refs }
    }
  }

  hasRelated(record, quotes) {
    const members = this.members(record, quotes)
    return !members.next().done && !members.next().done
  }

  read(projectKey, anchorId, quotes) {
    const anchor = this.#store.find(anchorId, [{ scope: 'project', projectKey }])
    if (!anchor) return []
    const records = []
    let memberCount = 0
    for (const { row, refs } of this.members(anchor, quotes)) {
      memberCount++
      for (const ref of refs) records.push({ ...row, content: ref.excerpt, sourceRefs: [ref] })
    }
    return memberCount >= 2 ? records : []
  }
}
