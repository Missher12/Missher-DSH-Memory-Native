import { hotRecord, hasExcerptOrigin } from './cache-records.js'
import { isValidProjectKey } from './paths.js'
import { matchesRecallAttribute } from './recall.js'
import { directQuoteRef } from './records.js'
import { MemoryIndex } from './search.js'

/**
 * Find parent records by their source excerpts even when the summary lost the
 * query terms. These are candidates only: sourceResolver must still verify
 * current grants, source bytes, opt-outs and deletion blocks before injection.
 */
export class SourceCandidateIndex {
  #store
  #projects = new Map()
  constructor(store) { this.#store = store }

  search(query, { projectKey, now = Date.now(), limit = 40 } = {}) {
    if (!isValidProjectKey(projectKey)) return []
    const cached = this.#ensure(projectKey)
    return cached.index.search(query, { projectKey, scopes:['project'], statuses:['active'], now, limit })
      .map(hit => ({ ...hit, record:cached.parents.get(hit.record.id) }))
  }

  // A negative result is useful only if every possible parent was checked.
  // On large scopes stop probing early and use the full lookup as before.
  maySupport(projectKey, accepts) {
    if (!isValidProjectKey(projectKey)) return false
    const { parents, index } = this.#ensure(projectKey)
    if (!index.size) return false
    if (parents.size > 40) return true
    for (const record of parents.values()) {
      if (!Array.isArray(record.sourceRefs)) continue
      for (const ref of record.sourceRefs) {
        if (directQuoteRef(ref) && accepts(ref, record)) return true
      }
    }
    return false
  }

  // On a local coding turn the only fallback consumer is sourceResolver.
  // Prove that every potentially useful excerpt is already in its first
  // (indexed) lane. A null result preserves the full fusion path. The map
  // is per-turn only and does not certify permissions or authorize a quote.
  localCandidates(plans, { projectKey, now }) {
    const candidates = new Map()
    const needsPool = this.maySupport(projectKey, (ref, record) => {
      for (const plan of plans) {
        if (plan.timeIntent.kind !== 'current') continue
        if (plan.personalQuestion || plan.detail || plan.quantity) return true
        if (!matchesRecallAttribute({ record: { content: ref.excerpt } }, plan.query, null, plan.entityTerms)) continue
        if (!candidates.has(plan)) candidates.set(plan,
          this.search(plan.searchQuery ?? plan.query, { projectKey, now, limit: 40 }))
        if (!candidates.get(plan).some(hit => hit.record.id === record.id)) return true
      }
      return false
    })
    return needsPool ? null : candidates
  }

  #ensure(projectKey) {
    let cached = this.#projects.get(projectKey)
    if (!cached) cached = { index: new MemoryIndex(), parents: new Map() }
    this.#projects.delete(projectKey)
    this.#projects.set(projectKey, cached)
    // Bound derived memory without omitting any authority: evicted scopes are
    // rebuilt on their next missing-evidence lookup, never during startup.
    if (this.#projects.size > 4) this.#projects.delete(this.#projects.keys().next().value)
    const view = this.#store.excerptView?.(projectKey) ?? this.#store.orderedView?.('project', projectKey)
    if (!view || cached.revision !== view.revision) {
      this.#refresh(cached, projectKey, view?.rows ?? this.#store.list('project', projectKey))
      cached.revision = view?.revision
    }
    return cached
  }

  #refresh(cached, projectKey, records) {
    const live = new Set()
    for (const record of records) {
      const meta = hotRecord(record)
      if (meta.scope !== 'project' || meta.projectKey !== projectKey || meta.status !== 'active') continue
      if (!hasExcerptOrigin(record)) continue
      live.add(meta.id)
      if (cached.parents.get(meta.id) === record) continue
      cached.index.remove(meta.id)
      cached.parents.set(meta.id, record)
      const refs = Array.isArray(record.sourceRefs) ? record.sourceRefs : []
      const excerpts = refs.filter(directQuoteRef).map(ref => ref.excerpt)
      if (!excerpts.length) continue
      cached.index.upsert({
        id:meta.id,kind:meta.kind,scope:'project',projectKey,status:'active',
        content:[...new Set(excerpts)].join('\n'),tags:[],topic:null,
        confidence:meta.confidence,importance:meta.importance,revision:meta.revision,
        observedAt:meta.observedAt,updatedAt:meta.updatedAt,validFrom:record.validFrom,validTo:meta.validTo,
      })
    }
    for (const id of cached.parents.keys()) {
      if (live.has(id)) continue
      cached.parents.delete(id)
      cached.index.remove(id)
    }
  }
}
