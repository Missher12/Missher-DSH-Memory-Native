import { setImmediate as yieldToHost } from 'node:timers/promises'
import { hasForgottenRecordSource } from './capture-journal.js'
import { directQuoteRef, looksSensitive, matchesSourceMessage } from './records.js'
import { isRecallSourceStatement, readGrantedSource } from './source-passages.js'
import { sourceSentences } from './sentences.js'
import { sourceAvailableAt, sourceTimeReference } from './source-time.js'
import { estimateTokens } from './recall.js'

const fields = {
  next: /^(?:下一步|接下来|next step)\s*(?:[:：,，]|(?=\p{L}))/iu,
  pending: /^(?:待确认|待解决|未决|卡点|blocked on|pending)\s*(?:[:：,，]|(?=\p{L}))/iu,
  rejected: /^(?:已否决|不采用|放弃方案|已排除|rejected)\s*[:：]/iu,
  verified: /^(?:验收结果|验收|验证结果|实测|verification)\s*[:：]/iu,
  decision: /^(?:已决定|最终决定|当前结论|decision)\s*[:：]/iu,
  progress: /^(?:[^:：。!?！？]{0,24}(?:停点|进度)\s*[:：]|[^。!?！？]{0,28}(?:已完成|做到|停在)|(?:progress|stopped at)\s*[:：])/iu,
}
const classify = text => Object.keys(fields).find(key => fields[key].test(text))
const normalize = text => String(text ?? '').normalize('NFKC').trim().toLowerCase()

export function explicitHandoffSubject(query) {
  if (/当时|历史|为什么|上上次|那时|曾经|之前的|yesterday|previously/iu.test(query)) return null
  const match = /^(?:请问)?([\p{L}\p{N} ._/-]{0,48}?)(?:现在|目前|上次)?(?:停在哪(?:里|了)?|做到哪(?:里|了)?|进度(?:如何|怎么样|到哪了)?|到哪了)[，,、。？? ]*(?:(?:下一步|接下来|还有什么|待确认|卡点|验收|有什么)[^。]{0,64})?[？?。]?$/u.exec(query.trim())
  return match && /哪|如何|怎么样|下一步|待确认|[?？]/u.test(query) ? match[1].trim() : null
}

function update(map, record) {
  map.delete(record.id)
  if (record.scope === 'project' && record.evidenceRole === 'user' && !record.quoted &&
      ['episode', 'fact', 'decision'].includes(record.kind) &&
      record.sourceRefs?.some(ref => directQuoteRef(ref) && classify(ref.excerpt))) {
    map.set(record.id, record.revision)
  }
}

// The directory contains no copies of text or grants. Partial builds never
// serve queries. A write invalidates an interrupted scan, or patches a warm one.
export class ProjectContinuity {
  #projects = new Map()
  #scans = new Map()
  #unsubscribe
  dirty = true
  constructor(store) {
    this.store = store
    this.#unsubscribe = store.addChangeListener(({ type, state, records, id }) => {
      const key = state?.projectKey
      if (!key) return
      this.#scans.delete(key)
      const map = this.#projects.get(key)
      if (map && type === 'upsert') for (const record of records) update(map, record)
      else if (map && type === 'remove') map.delete(id)
      else { this.#projects.delete(key); this.dirty = true }
    })
  }
  dispose() { this.#unsubscribe(); this.#projects.clear(); this.#scans.clear() }

  async organize(ready) {
    this.dirty = false
    for (const key of this.store.listProjects()) {
      if (!ready()) { this.dirty = true; return }
      if (this.#projects.has(key)) continue
      const scan = this.#scans.get(key) ?? { map: new Map(), rows: this.store.recordsInScope('project', key) }
      this.#scans.set(key, scan)
      while (this.#scans.get(key) === scan) {
        if (!ready()) { this.dirty = true; return }
        const until = performance.now() + 6
        do {
          const row = scan.rows.next()
          if (row.done) {
            this.#projects.set(key, scan.map)
            this.#scans.delete(key)
            break
          }
          update(scan.map, row.value)
        } while (performance.now() < until)
        if (this.#scans.has(key)) await yieldToHost()
      }
    }
  }

  *records(key) {
    let map = this.#projects.get(key)
    if (!map) {
      map = new Map()
      for (const record of this.store.recordsInScope('project', key)) update(map, record)
      this.#scans.delete(key)
      this.#projects.set(key, map)
    }
    const scope = [{ scope: 'project', projectKey: key }]
    for (const [id, revision] of map) {
      const record = this.store.find(id, scope)
      if (record?.revision === revision) yield record
    }
  }

  summary(projectKey, topic) {
    const result = selectProjectHandoff(this.store, null, { continuity: this, projectKey, subject: topic,
      now: Date.now(), maxTokens: Infinity, exactTopic: Boolean(topic) })
    return result?.summary ?? null
  }
}

export function isPastPermission(text) {
  return /授权|获准|允许|批准|许可|可以(?:直接|执行|发|上|推|部署|安装)|(?:上|发|推)\s*git|付费|permission|approved|authori[sz]ed|go ahead|(?:git\s+)?push\b/iu.test(text)
}

function safe(text) {
  return !/[<>\x60]/u.test(text) && !looksSensitive(text) && !isPastPermission(text) && isRecallSourceStatement(text)
}

// Inspect only a complete sentence and its immediate neighbours. Offsets
// are measured in the original UTF-16 string, even in very long messages.
function statements(source, anchor) {
  const { text } = source
  if (text.includes('\x60\x60\x60') && (text.slice(0,anchor.from).match(/\x60\x60\x60/gu)?.length ?? 0) % 2) return []
  const start = Math.max(0, anchor.from - 1024)
  const end = Math.min(text.length, anchor.to + 1024)
  const sentences = sourceSentences(text.slice(start, end))
  const rows = []
  let cursor = start
  for (const excerpt of sentences) {
    const from = text.indexOf(excerpt, cursor)
    const to = cursor = from + excerpt.length
    if (start && from === start || end !== text.length && to === end) continue
    rows.push({ from, to, excerpt, field: classify(excerpt) })
  }
  const pos = rows.findIndex(row => row.from === anchor.from && row.to === anchor.to)
  if (pos < 0 || !rows[pos].field || !safe(anchor.excerpt)) return []
  const result = [rows[pos]]
  if (rows[pos].field !== 'progress') return result
  // Older extractors sometimes anchored only the first line of a block.
  for (const row of rows.slice(pos + 1)) {
    if (!row.field || row.field === 'progress' || row.excerpt.length > 240 || !safe(row.excerpt)) break
    result.push(row)
  }
  return result
}

function latest(rows) {
  if (!rows.length) return null
  const first = rows.reduce((a, b) => b.at > a.at ? b : a)
  if (rows.some(row => row.at === first.at && row.ref.excerpt !== first.ref.excerpt)) return null
  return first
}

export function selectProjectHandoff(store, index, { projectKey, subject, now, maxTokens,
  eligible = () => true, continuity, exactTopic = false }) {
  if (maxTokens <= 0) return null
  const named = normalize(subject)
  const records = continuity ? continuity.records(projectKey) : store.recordsInScope('project', projectKey)
  const originals = new Map(), groups = new Map(), tracked = new Set(), withdrawn = new Map()
  for (const record of records) {
    if (record.projectKey !== projectKey || record.scope !== 'project' || record.evidenceRole !== 'user' || record.quoted) continue
    const topic = normalize(record.topic)
    if (named && named !== topic && (exactTopic || !record.sourceRefs?.some(ref =>
      directQuoteRef(ref) && fields.progress.test(ref.excerpt) && normalize(ref.excerpt).startsWith(named)))) continue
    for (const anchor of record.sourceRefs ?? []) {
      if (!directQuoteRef(anchor) || !classify(anchor.excerpt)) continue
      tracked.add(anchor.sourceId + ':' + anchor.from)
      if (record.status === 'candidate' || record.validFrom > now) continue
      const key = topic || anchor.sourceId
      const withdraw = () => {
        const id = key + ':' + classify(anchor.excerpt)
        const at = anchor.eventTime ?? anchor.at ?? record.observedAt ?? record.updatedAt
        withdrawn.set(id, Math.max(withdrawn.get(id) ?? 0, at))
      }
      // A withdrawn update is a boundary, never a reason to fall back to
      // an older conclusion. Only non-content metadata survives this check.
      if (record.status !== 'active' || (record.validTo != null && record.validTo <= now) ||
          (record.revision > 1 && !record.content.includes(anchor.excerpt)) ||
          looksSensitive(record.content) || hasForgottenRecordSource(store.root, record) || !eligible(record)) {
        withdraw()
        continue
      }
      if (!originals.has(anchor.sourceId)) {
        if (originals.size >= 8) originals.delete(originals.keys().next().value)
        originals.set(anchor.sourceId, readGrantedSource(store.root, anchor.sourceId, projectKey))
      }
      const source = originals.get(anchor.sourceId)
      if (!matchesSourceMessage(anchor, source) || source.text.slice(anchor.from, anchor.to) !== anchor.excerpt) { withdraw(); continue }
      const timing = sourceTimeReference(source)
      if (!sourceAvailableAt(timing, now)) continue
      if (!groups.has(key)) groups.set(key, [])
      for (const { excerpt, from, to, field } of statements(source, anchor)) {
        const ref = { ...anchor, from, to, excerpt, ...timing }
        groups.get(key).push({ field, record, ref, at: timing.eventTime ?? source.at, adjacent: from !== anchor.from })
      }
    }
  }
  const tasks = []
  for (const [key, candidates] of groups) {
    const rows = candidates.filter(row => row.at > (withdrawn.get(key + ':' + row.field) ?? -Infinity))
    const progress = latest(rows.filter(row => row.field === 'progress'))
    if (progress) tasks.push({ progress, rows })
  }
  if (tasks.length !== 1) return null
  const { progress, rows } = tasks[0]
  const chosen = [progress]
  for (const field of ['rejected', 'decision', 'verified', 'next', 'pending']) {
    const match = latest(rows.filter(row => row.field === field && row.at >= progress.at &&
      (!row.adjacent || !tracked.has(row.ref.sourceId + ':' + row.ref.from))))
    if (match) chosen.push(match)
  }
  const lines = ['[项目接续 · 用户原话]'], grouped = new Map(), summary = []
  for (const { field, record, ref, at } of chosen) {
    const line = '- ' + ref.excerpt
    if (estimateTokens([...lines, line].join('\n')) > maxTokens) {
      if (field === 'progress') return null
      continue
    }
    lines.push(line)
    summary.push({ field, id: record.id, revision: record.revision, at, ref, topic: record.topic })
    const groupId = record.id
    if (!grouped.has(groupId)) grouped.set(groupId, { record, refs: [], lines: [] })
    const group = grouped.get(groupId)
    group.refs.push(ref)
    group.lines.push(line)
  }
  const injected = Array.from(grouped.values(), group => ({
    row: { hit: { handoff: true, record: { ...group.record, sourceRefs: group.refs } } }, text: group.lines.join('\n'),
  }))
  // Count unique messages for the handoff, but retain every contributing
  // record revision for receipt rendering and targeted invalidation.
  const sources = new Map()
  for (const { row: { hit } } of injected) {
    const id = hit.record.sourceRefs[0].sourceId
    if (!sources.has(id)) sources.set(id, hit)
  }
  return { text: lines.join('\n'), hits: [...sources.values()], injected, summary,
    omitted: summary.length !== chosen.length }
}
