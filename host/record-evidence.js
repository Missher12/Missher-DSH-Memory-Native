import { locateSourceSentence } from './capture-evidence.js'
import { legacyMessageSourceId } from './capture-journal.js'
import { isValidProjectKey } from './paths.js'
import { directQuoteRef, looksSensitive, matchesSourceMessage } from './records.js'
import { isRecallSourceStatement, readGrantedSource } from './source-passages.js'
import { sourceAvailableAt, sourceTimeReference } from './source-time.js'

const withoutTerminator = text => text.trim().replace(/[。.!！;；]$/u, '')

export function verifyOriginalRef(root, ref, projectKey, now) {
  if (!directQuoteRef(ref)) return false
  const source = readGrantedSource(root, ref.sourceId, projectKey)
  return matchesSourceMessage(ref, source) && source.text.slice(ref.from, ref.to) === ref.excerpt &&
    sourceAvailableAt(sourceTimeReference(source), now)
}

/** A read-time citation for an old, anchored record. It grants no new access. */
export function resolveLegacyOriginal(root, record, projectKey, now = Date.now(), body) {
  if (!isValidProjectKey(projectKey) || record.status === 'deleted' || record.quoted ||
      (record.scope !== 'global' && record.projectKey !== projectKey) ||
      (record.evidenceRole != null && record.evidenceRole !== 'user')) return null
  const anchors = record.sourceRefs?.filter(ref => !directQuoteRef(ref) && ref.role === 'user' && ref.sourceKind === 'user')
  if (!anchors?.length) return null
  const content = body ?? record.content
  if (typeof content !== 'string' || content.length > 240 || looksSensitive(content)) return null
  const needle = withoutTerminator(content)
  if (needle.length < 4) return null
  for (const ref of anchors) {
    const sourceId = ref.sourceId ?? legacyMessageSourceId(record, ref, content)
    if (!sourceId) continue
    const source = readGrantedSource(root, sourceId, projectKey)
    if (!matchesSourceMessage({ ...ref, sourceId }, source)) continue
    const span = locateSourceSentence({ source, from: 0, to: source.text.length }, needle)
    if (!span || withoutTerminator(span.excerpt) !== needle || !isRecallSourceStatement(span.excerpt)) continue
    const timing = sourceTimeReference(source)
    if (!sourceAvailableAt(timing, now)) continue
    return { sourceId, sessionId: source.sessionId, messageId: source.messageId, role: source.role,
      sourceKind: source.sourceKind, ...timing, ...span }
  }
  return null
}
