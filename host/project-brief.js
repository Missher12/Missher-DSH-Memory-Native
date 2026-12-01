import { hotRecord } from './cache-records.js'
import { projectQuoteReader } from './project-topics.js'
import { isValidProjectKey } from './paths.js'
import { estimateTokens, formatMemoryLine, hasMeaningfulMatch } from './recall.js'

const SECTIONS = [
  ['current', '当前事实与约束'],
  ['decisions', '已确认的决定'],
  ['history', '历史变化'],
  ['unresolved', '待确认与待生效'],
]
const time = value => Number.isFinite(value) ? value : null

function sectionFor(record, now) {
  const meta = hotRecord(record)
  if (meta.status === 'candidate') return 'unresolved'
  if (meta.status === 'archived' || meta.status === 'superseded') return 'history'
  if (meta.status !== 'active') return null
  if (time(record.validFrom) !== null && record.validFrom > now) return 'unresolved'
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
  const groups = new Map(SECTIONS.map(([id]) => [id, []]))
  const { topics, relatedTo } = input
  store.refreshScope?.('project', projectKey)
  const quotes = projectQuoteReader(store, projectKey)
  const records = relatedTo == null ? store.list('project', projectKey)
    : organizeQuotes(topics?.read(projectKey, relatedTo, quotes) ?? [], now)
  for (const record of records) {
    const meta = hotRecord(record)
    if (meta.scope !== 'project' || meta.projectKey !== projectKey) continue
    const section = relatedTo != null && record.conflict ? 'unresolved' : sectionFor(record, now)
    if (section !== null) groups.get(section).push(record)
  }
  // Paging happens before reading text or source excerpts from lazy records.
  let total = 0, remaining = limit
  const sections = []
  for (const [id, title] of SECTIONS) {
    const records = groups.get(id)
    const start = Math.max(0, offset - total)
    const page = remaining > 0 ? records.slice(start, start + remaining) : []
    remaining -= page.length
    total += records.length
    if (!page.length) continue
    sections.push({ id, title, items: page.map(record => ({
      id: record.id,
      ...(relatedTo == null && topics?.hasRelated(record, quotes) ? { relatedTopic: record.topic } : {}),
      ...(relatedTo != null ? { members: record.members, conflict: record.conflict === true } : {}),
      revision: record.revision,
      kind: record.kind,
      scope: 'project',
      projectKey,
      content: record.content,
      status: record.status,
      // Legacy message-only references remain inspectable. Source-backed
      // excerpts must still resolve to an authorized original at read time.
      sourceRefs: (relatedTo != null ? record.sourceRefs
        : [...(record.sourceRefs ?? []).filter(ref => !ref.sourceId), ...quotes(record, true)]).map(ref => ({ ...ref })),
      validFrom: time(record.validFrom),
      validTo: time(record.validTo),
      observedAt: time(record.observedAt),
      supersedesId: record.supersedesId ?? null,
    })) })
  }
  return { projectKey, sections, total, limit, offset, nextOffset: offset + limit < total ? offset + limit : null }
}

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
