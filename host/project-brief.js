import { hotRecord, isPinned } from './cache-records.js'
import { projectQuoteReader } from './project-topics.js'
import { directQuoteRef } from './records.js'
import { resolveLegacyOriginal } from './record-evidence.js'
import { isValidProjectKey } from './paths.js'
import { estimateTokens, formatMemoryLine, hasMeaningfulMatch } from './recall.js'

const SECTIONS = [
  ['current', '当前事实与约束'],
  ['decisions', '已确认的决定'],
  ['history', '历史变化'],
  ['unresolved', '待确认与待生效'],
]
const time = value => Number.isFinite(value) ? value : null

function sectionFor(meta, now) {
  if (meta.status === 'candidate') return 'unresolved'
  if (meta.status === 'archived' || meta.status === 'superseded') return 'history'
  if (meta.status !== 'active') return null
  if (time(meta.validFrom) !== null && meta.validFrom > now) return 'unresolved'
  if (time(meta.validTo) !== null && meta.validTo <= now) return 'history'
  if (meta.kind === 'episode') return 'history'
  return meta.kind === 'decision' ? 'decisions' : 'current'
}

// Collapse identical, equally effective quotations in the view only. A numeric
// difference is ambiguous only when the surrounding words and units agree.
function organizeQuotes(records, now) {
  const rows = new Map(), values = new Map()
  for (const row of records) {
    const key = JSON.stringify([row.content, row.status, row.kind, row.validFrom, row.validTo, row.supersedesId])
    const previous = rows.get(key)
    if (previous) {
      if (!previous.members.some(item => item.id === row.id)) previous.members.push({ id: row.id, revision: row.revision })
      if (!previous.sourceRefs.some(ref => ref.sourceId === row.sourceRefs[0].sourceId && ref.from === row.sourceRefs[0].from)) {
        previous.sourceRefs.push(...row.sourceRefs)
      }
      continue
    }
    const record = { ...row, members: [{ id: row.id, revision: row.revision }] }
    rows.set(key, record)
    if (!['current', 'decisions'].includes(sectionFor(row, now))) continue
    const text = row.content.normalize('NFKC').replace(/\s+/gu, ' ').trim()
    const numbers = text.match(/\d+(?:[:.]\d+)*/gu)
    if (numbers?.length !== 1) continue
    const template = text.replace(/\d+(?:[:.]\d+)*/gu, '#')
    if (!values.has(template)) values.set(template, new Map())
    const alternatives = values.get(template), value = numbers[0]
    if (!alternatives.has(value)) alternatives.set(value, [])
    alternatives.get(value).push(record)
  }
  for (const alternatives of values.values()) {
    if (alternatives.size < 2) continue
    for (const entries of alternatives.values()) {
      for (const entry of entries) entry.conflict = true
    }
  }
  return [...rows.values()]
}

/** A live view of current authority revisions, never a second summary store. */
export function deriveProjectBrief(store, input) {
  const { projectKey, limit = 100, offset = 0, now = Date.now() } = input ?? {}
  if (!isValidProjectKey(projectKey)) throw new TypeError('projectKey is required and must identify one project')
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError('limit must be an integer from 1 to 200')
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative safe integer')
  if (!Number.isFinite(now)) throw new TypeError('now must be a finite timestamp')
  const { topics, relatedTo } = input
  const directory = input.directory === true && relatedTo == null
  const order = directory ? [['rules', '置顶约定'], ...SECTIONS] : SECTIONS
  store.refreshScope?.('project', projectKey)
  const quotes = projectQuoteReader(store, projectKey)
  const view = relatedTo != null
    ? { rows:organizeQuotes(topics?.read(projectKey, relatedTo, quotes) ?? [], now) }
    : store.orderedView?.('project', projectKey) ?? { rows:store.list('project', projectKey) }
  // Group references once, but resolve quotes and check grants for each page.
  // A clock change can cross either edge of a validity interval without a write.
  let grouped = view.brief
  if (!grouped || grouped.directory !== directory || now < grouped.at || now >= grouped.expires) {
    const all = {}, byTopic = new Map()
    let expires = Infinity
    for (const record of view.rows) {
      const meta = hotRecord(record)
      if (meta.scope !== 'project' || meta.projectKey !== projectKey || meta.status === 'deleted') continue
      if (meta.validFrom > now) expires = Math.min(expires, meta.validFrom)
      if (meta.validTo > now) expires = Math.min(expires, meta.validTo)
      const section = relatedTo != null && record.conflict ? 'unresolved' : sectionFor(meta, now)
      if (section === null) continue
      const bucket = directory && section === 'decisions' && isPinned(record) ? 'rules' : section
      ;(all[bucket] ??= []).push(record)
      if (!directory || !meta.topic) continue
      if (!byTopic.has(meta.topic)) byTopic.set(meta.topic, { count: 0 })
      const topic = byTopic.get(meta.topic)
      topic.count++
      ;(topic[bucket] ??= []).push(record)
    }
    grouped = view.brief = { all, byTopic, directory, at:now, expires,
      counts:Array.from(byTopic, ([name, group]) => [name, group.count]).sort((a,b) => b[1]-a[1]) }
  }
  const groups = directory && input.topic ? grouped.byTopic.get(input.topic) : grouped.all
  // Paging happens before reading text or source excerpts from lazy records.
  let total = 0, remaining = limit
  const sections = []
  for (const [id, title] of order) {
    const records = groups?.[id] ?? []
    const start = Math.max(0, offset - total)
    const page = remaining > 0 ? records.slice(start, start + remaining) : []
    remaining -= page.length
    total += records.length
    if (!page.length) continue
    sections.push({ id, title, items: page.map(record => {
      const content = record.content
      const verified = relatedTo != null ? record.sourceRefs : quotes(record, true)
      const recovered = relatedTo == null && !verified.some(directQuoteRef)
        ? resolveLegacyOriginal(store.root, record, projectKey, now, content) : null
      const sourceRefs = recovered ? [recovered] : relatedTo != null ? verified
        : [...(record.sourceRefs ?? []).filter(ref => !ref.sourceId), ...verified]
      return {
        id: record.id,
        ...(relatedTo == null && topics?.hasRelated(record, quotes) ? { relatedTopic: record.topic } : {}),
        ...(relatedTo != null ? { members: record.members, conflict: record.conflict === true } : {}),
        ...(input.directory ? { updatedAt: time(record.updatedAt) } : {}),
        revision: record.revision,
        kind: record.kind,
        scope: 'project',
        projectKey,
        content,
        status: record.status,
        sourceRefs: sourceRefs.map(ref => ({ ...ref })),
        provenance: recovered || verified.some(directQuoteRef) ? 'original' : 'record',
        validFrom: time(record.validFrom),
        validTo: time(record.validTo),
        observedAt: time(record.observedAt),
        supersedesId: record.supersedesId ?? null,
      }
    }) })
  }
  return { projectKey, sections, total, limit, offset,
    ...(directory ? { directory: grouped.counts.map(([name,count]) => ({name,count})) } : {}),
    nextOffset: offset + limit < total ? offset + limit : null }
}

export { selectProjectHandoff } from './project-continuity.js'

/** Read only the shortlisted current decisions from the warm project index. */
export function selectOpeningBrief(store, index, {
  projectKey, subject, now, maxTokens, maxItems, existing, eligible,
}) {
  if (maxItems <= 0 || maxTokens <= 0) return null
  const scopes = [{ scope: 'project', projectKey }]
  const seen = new Set([...(existing?.ids ?? []), ...(existing?.profileIds ?? [])])
  const candidates = index.search(subject, { scopes: ['project'], projectKey, statuses: ['active'],
    kinds: ['decision'], now, limit: 12 })
  const hits = [], lines = ['[项目档案] 以下是已置顶的项目背景。']
  for (const hit of candidates) {
    if (seen.has(hit.record.id) || !hasMeaningfulMatch(hit.matched)) continue
    const record = store.find(hit.record.id, scopes)
    if (!record?.pinned || record.revision !== hit.record.revision || !eligible(record)) continue
    const line = formatMemoryLine(record)
    if (!line || lines.includes(line) || existing?.text.includes(line)) continue
    if (estimateTokens([...lines, line].join('\n')) > maxTokens) continue
    lines.push(line)
    hits.push({ ...hit, record })
    if (hits.length === maxItems) break
  }
  return hits.length === 0 ? null : { text: lines.join('\n'), hits }
}
