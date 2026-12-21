/**
 * Extraction prompt + response parsing.
 *
 * The prompt asks for a strict JSON payload of memory operations. `parse()`
 * accepts the model's text, tolerates a fenced code block and surrounding
 * prose, and returns the operation list. Validation of each item stays in
 * `records.buildRecord`, so a malformed item never reaches the store.
 *
 * @module dsh-memory/host/extract
 */

import { normalizeContent } from './records.js'

export const MAX_MEMORIES_PER_PASS = 4
const MAX_MEMORIES_PER_SCOPED_COMPLETION = 20
export const MAX_EXISTING = 6
export const MAX_EXISTING_CONTENT_CHARS = 80

export function extractionItemLimit(value) {
  if (value === null) return Infinity
  return Number.isSafeInteger(value)
    ? Math.min(MAX_MEMORIES_PER_SCOPED_COMPLETION, Math.max(MAX_MEMORIES_PER_PASS, value)) : MAX_MEMORIES_PER_PASS
}

const extractionRules = maxItems => `你是记忆抽取器。从对话中提取跨会话仍有价值的信息，只输出 JSON。

类型：preference（用户稳定偏好/习惯）、fact（项目/技术事实、约束、环境）、decision（已做出的选择及理由）、episode（任务中可复用的教训）。
不保存：一次性细节、未确认猜测、助手建议、敏感信息（密钥/密码/证件）、与已有记忆完全重复的内容。
证据要求：只有用户自己说过的内容才能作为 preference/fact/decision 的用户事实；助手建议、推测、引用资料只能作为上下文，不能当成用户确认。用户转述或引用第三方资料时 quoted=true，仍按候选处理。每条 memory 必须在 evidence 中列出对话行开头的 [src_…] 来源 id，最多 3 个。

操作：ADD 新增；UPDATE 补充或修正（targetId=旧 id）；SUPERSEDE 旧事实失效（targetId=旧 id）；NOOP 无可存内容（memories 为空数组）。

要求：
- content 一句完整、可独立理解，保持原文语言，不超过 120 字。
- scope 只能是 global（跨项目偏好）或 project（当前项目）。
- confidence 与 importance 取 0..1，不确定的给低 confidence。
- evidence 只能引用本次对话中出现的 [src_…] id；没有用户直接证据就不要输出该条。
- 普通聊天里的确定决定也要保存。用户明确说出的决定、变更原因、否定和条件一起保留；只提到决定就不补理由。每条用 quotes 列出最多三段支持 content 的用户原句（sourceId 和逐字 text），不要改写引文，不截掉否定或条件。不同对象的配置分别存，不因词相似而覆盖。改值应 SUPERSEDE，只有原值继续成立的补充才 UPDATE。
- quoted 为 true 表示内容来自引用/转述，不是用户直接确认。
- topic 是 2–8 字主题标签，没有就留空字符串。
- ${Number.isFinite(maxItems) ? `最多输出 ${maxItems} 条。` : '逐条输出本段所有有依据、值得长期保存的独立信息。'}只输出 JSON，不要解释，不要 markdown 代码块。
- complete=true 仅当本段所有可记信息都已输出、没有遗漏。还有未输出内容时 complete=false。
- 只写用户证据直接支持的事实；助手文本里提到的项目名/实体不能擅自加到用户没有指定的事实上。
- 补全请求中会列出本段已应用内容；只输出遗漏，禁止重复改写已应用条目。
- 用户明确要求长期保存的项目名称、代号、配置标识等，即使很短、看起来像测试内容也要保存；纯填充文本可以忽略，但不得因此丢掉明确保存的标识。

输出格式：
{"memories":[{"op":"ADD","kind":"fact","scope":"project","content":"…","topic":"…","tags":["…"],"confidence":0.8,"importance":0.6,"targetId":null,"quoted":false,"evidence":["src_…"],"quotes":[{"sourceId":"src_…","text":"用户原句"}]}],"complete":true,"skipReason":""}`

function sourceLabelText(item) {
  if (item.role === 'assistant') return '助手'
  if (item.sourceKind === 'user' || item.sourceKind === 'unknown') return '用户'
  return `上下文（${item.sourceKind ?? 'unknown'}）`
}

/**
 * Build the single user message text for one extraction pass.
 * @param {{ transcript: string, existing: object[], now: number }} input
 */
export function buildExtractionPrompt(input) {
  const existing = Array.isArray(input.existing) ? input.existing : []
  const existingText = existing.length === 0
    ? '（暂无相关旧记忆）'
    : existing.slice(0, MAX_EXISTING).map((record) => {
      const content = String(record.content ?? '').replace(/\s+/gu, ' ').trim()
      const clipped = content.length > MAX_EXISTING_CONTENT_CHARS
        ? `${content.slice(0, MAX_EXISTING_CONTENT_CHARS - 1)}…`
        : content
      return `- [${record.id}] (${record.kind}/${record.status}) ${clipped}`
    }).join('\n')
  const context = Array.isArray(input.context) ? input.context.filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string' && item.text.trim() !== '') : []
  const applied = Array.isArray(input.applied) ? input.applied.filter((item) => typeof item === 'string' && item.trim() !== '') : []
  const appliedText = applied.length === 0
    ? null
    : applied.map((item, index) => `${index + 1}. ${item.slice(0, 240)}`).join('\n')
  const transcript = String(input.transcript ?? '')
  const sections = [extractionRules(extractionItemLimit(input.maxItems)), '', '## 已有相关记忆', existingText, '']
  if (context.length > 0) {
    sections.push('## 消息开头语境（仅供解释，不是本次证据）')
    sections.push(context.slice(0, 4).map((item) => `[${item.sourceId}] ${sourceLabelText(item)}：${item.text.slice(0, 600)}`).join('\n\n'))
    sections.push('')
  }
  if (input.explicit === true) {
    sections.push('## 明确保存意图', '本条用户消息明确要求长期保存；请覆盖本段所有可长期保存的事实、项目名称、代号和配置标识。用户明确要求保存的短标识不能当一次性细节丢弃。', '')
  }
  if (appliedText !== null) sections.push('## 本段已应用，勿重复', appliedText, '')
  sections.push('## 本次对话', transcript)
  return sections.join('\n')
}

// A provider can emit trailing separators even with a normal stop. Only
// remove those separators, never change strings, invent values or close a
// truncated structure. All normal schema and authority checks still apply.
export function parseModelJSON(text) {
  try { return { value: JSON.parse(text), repaired: false } } catch (error) {
    let string = false, start = 0, previous = ''
    const parts = []
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      if (string) {
        if (c === '\\') i++
        else if (c === '"') { string = false; previous = c }
        continue
      }
      if (c === '"') { string = true; continue }
      if (c === ',' && previous && !'[{: ,'.includes(previous)) {
        let j = i + 1
        while (j < text.length && /\s/u.test(text[j])) j++
        if (text[j] === ']' || text[j] === '}') {
          parts.push(text.slice(start, i))
          start = i + 1
        }
      }
      if (!/\s/u.test(c)) previous = c
    }
    if (!parts.length) throw error
    parts.push(text.slice(start))
    return { value: JSON.parse(parts.join('')), repaired: true }
  }
}

/** Recover only fully parsed objects from a model's truncated JSON array. */
export function recoverJsonArrayObjects(text, open, maxItems) {
  const items = []
  let depth = 0
  let objectStart = -1
  let inString = false
  let escaped = false
  for (let index = open + 1; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
    } else if (char === '{') {
      if (depth === 0) objectStart = index
      depth += 1
    } else if (char === '}') {
      if (depth === 0) continue
      depth -= 1
      if (depth === 0 && objectStart >= 0) {
        try {
          const item = JSON.parse(text.slice(objectStart, index + 1))
          if (item !== null && typeof item === 'object' && !Array.isArray(item)) items.push(item)
        } catch {
          // One corrupt item does not invalidate its neighbours.
        }
        objectStart = -1
      }
    } else if (char === ']' && depth === 0) {
      break
    }
    if (items.length >= maxItems) break
  }
  return items.length === 0 ? null : items
}

function salvageMemories(text, maxItems) {
  const key = text.indexOf('"memories"')
  const open = key < 0 ? -1 : text.indexOf('[', key)
  return open < 0 ? null : recoverJsonArrayObjects(text, open, maxItems)
}

/** Turn the model text into an operation list. Throws on unusable output. */
export function parseExtraction(raw, requestMaxItems) {
  const maxItems = extractionItemLimit(requestMaxItems)
  const text = String(raw ?? '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('extraction response contains no JSON object')
  let parsed, repaired = false
  try {
    const result = parseModelJSON(text.slice(start, end + 1))
    parsed = result.value
    repaired = result.repaired
  } catch {
    const salvaged = salvageMemories(text, maxItems)
    if (salvaged === null) throw new Error('extraction response is not valid JSON')
    parsed = { memories: salvaged, complete: false }
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.memories)) {
    throw new Error('extraction response has no memories array')
  }
  const items = []
  for (const rawItem of parsed.memories.slice(0, maxItems)) {
    if (rawItem === null || typeof rawItem !== 'object') continue
    const op = typeof rawItem.op === 'string' ? rawItem.op.toUpperCase() : 'ADD'
    if (!['ADD', 'UPDATE', 'SUPERSEDE', 'NOOP'].includes(op)) continue
    const content = normalizeContent(rawItem.content)
    if (op === 'NOOP') continue
    if (content === '') continue
    items.push({
      op,
      targetId: typeof rawItem.targetId === 'string' && rawItem.targetId !== '' ? rawItem.targetId : null,
      kind: typeof rawItem.kind === 'string' ? rawItem.kind : 'fact',
      scope: typeof rawItem.scope === 'string' ? rawItem.scope : 'project',
      content,
      topic: typeof rawItem.topic === 'string' ? rawItem.topic : null,
      tags: Array.isArray(rawItem.tags) ? rawItem.tags : [],
      confidence: typeof rawItem.confidence === 'number' ? rawItem.confidence : 0.5,
      importance: typeof rawItem.importance === 'number' ? rawItem.importance : 0.5,
      validFrom: typeof rawItem.validFrom === 'number' ? rawItem.validFrom : null,
      validTo: typeof rawItem.validTo === 'number' ? rawItem.validTo : null,
      quoted: rawItem.quoted === true,
      quotes: Array.isArray(rawItem.quotes) ? rawItem.quotes.filter(q =>
        q && typeof q.sourceId === 'string' && typeof q.text === 'string' && q.text.trim() && q.text.length <= 240
      ).slice(0, 3) : [],
      evidence: Array.isArray(rawItem.evidence) ? rawItem.evidence.filter((id) => typeof id === 'string').slice(0, 3) : [],
    })
  }
  return {
    items,
    ...(repaired ? { repaired: true } : {}),
    skipReason: typeof parsed.skipReason === 'string' ? parsed.skipReason : '',
    complete: parsed.memories.length > maxItems ? false
      : parsed.complete === true ? true : parsed.complete === false ? false : undefined,
  }
}
