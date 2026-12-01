import { hotRecord } from './cache-records.js'
import { projectQuoteReader } from './project-topics.js'
import { directQuoteRef, matchesSourceMessage } from './records.js'
import { isRecallSourceStatement, readGrantedSource } from './source-passages.js'
import { sourceSentences } from './sentences.js'
import { sourceAvailableAt, sourceTimeReference } from './source-time.js'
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
  return { projectKey, sections, total, limit, offset, nextOffset: offset + limit < total ? offset + limit : null }
}

const HANDOFF_FIELDS = [
  /^(?:[^:：。!?！？]{0,24}(?:停点|进度)\s*[:：]|[^。!?！？]{0,28}(?:已完成|做到|停在)|(?:progress|stopped at)\s*[:：])/iu,
  /^(?:下一步|接下来|next step)\s*(?:[:：,，]|(?=\p{L}))/iu,
  /^(?:待确认|待解决|未决|卡点|blocked on|pending)\s*(?:[:：,，]|(?=\p{L}))/iu,
]
const subjectKey = value => String(value ?? '').normalize('NFKC').trim().toLowerCase()

/** Choose one actual user progress update. Each returned line is an exact in-scope quotation. */
export function selectProjectHandoff(store, index, { projectKey, subject, now, maxTokens, eligible }) {
  if (maxTokens <= 0) return null
  const scope = { scope: 'project', projectKey }
  const matches = index.search(subject || '停点 进度 已完成 下一步 待确认 progress next step', {
    scopes: ['project'], projectKey, statuses: ['active'], kinds: ['fact', 'decision', 'episode'], now, limit: 24,
  })
  const named = subjectKey(subject)
  const originals = new Map()
  const accepted = new Set()
  let latest = null
  for (const hit of matches) {
    const record = store.find(hit.record.id, [scope])
    if (!record || record.revision !== hit.record.revision || record.scope !== 'project' ||
        record.projectKey !== projectKey || record.evidenceRole !== 'user' || !eligible(record)) continue
    for (const anchor of record.sourceRefs ?? []) {
      if (!directQuoteRef(anchor) || accepted.has(anchor.sourceId)) continue
      if (!originals.has(anchor.sourceId)) {
        if (originals.size >= 12) continue
        originals.set(anchor.sourceId, readGrantedSource(store.root, anchor.sourceId, projectKey))
      }
      const source = originals.get(anchor.sourceId)
      if (!matchesSourceMessage(anchor, source) || source.text.length > 4000 ||
          source.text.slice(anchor.from, anchor.to) !== anchor.excerpt) continue
      const timing = sourceTimeReference(source)
      if (!sourceAvailableAt(timing, now)) continue
      const sentences = sourceSentences(source.text)
      const statements = HANDOFF_FIELDS.map(pattern => sentences.filter(sentence =>
        sentence.length <= 160 && !/[<>\x60]/u.test(sentence) && pattern.test(sentence) && isRecallSourceStatement(sentence)))
      if (statements.some(group => group.length > 1)) continue
      const [progress, next, pending] = statements.map(group => group[0])
      if (!progress || ![progress, next, pending].includes(anchor.excerpt)) continue
      const inlineNext = /[,，;；]\s*(?:下一步|接下来|待确认|待解决|next step\b|pending\b)/iu.test(progress)
      if (!next && !pending && !inlineNext) continue
      if (named && !subjectKey(progress).includes(named) && subjectKey(record.topic) !== named) continue
      accepted.add(source.id)
      const at = timing.eventTime ?? source.at
      if (!latest || at > latest.at) latest = { hit, record, source, timing, at, statements: [progress, next, pending], ambiguous: false }
      else if (at === latest.at) latest.ambiguous = true
    }
  }
  if (!latest || latest.ambiguous) return null
  const { hit, record, source, timing, statements } = latest
  const heading = '[项目接续 · 用户原话]'
  const lines = [], sourceRefs = []
  for (const excerpt of statements.filter(Boolean)) {
    const line = '- ' + excerpt
    if (estimateTokens([heading, ...lines, line].join('\n')) > maxTokens) continue
    const from = source.text.indexOf(excerpt)
    sourceRefs.push({ sourceId: source.id, sessionId: source.sessionId, messageId: source.messageId, role: source.role,
      sourceKind: source.sourceKind, from, to: from + excerpt.length, excerpt, ...timing })
    lines.push(line)
  }
  if (!sourceRefs.some(ref => ref.excerpt === statements[0])) return null
  const evidence = { ...hit, record: { ...record, sourceRefs } }
  return { text: [heading, ...lines].join('\n'), hits: [evidence],
    injected: [{ row: { hit: evidence }, text: lines.join('\n') }] }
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
