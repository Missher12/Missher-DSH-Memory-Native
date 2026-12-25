import { conflictsRecallProject, entityResidueForPart, recallNamedProjectTerms, recallSubjectTerms } from './recall.js'
import { isRecallSourceStatement } from './source-passages.js'
import { sourceResolver } from './source-recall.js'
import { TOPIC_LIMIT } from './records.js'

// A policy name is often saved only in the topic. Recognize a whole request
// for that policy, never a title embedded in an arbitrary task or value query.
const POLICY_REQUESTS = [
  /^(?:(?:我们)?(?:关于|对于|对|针对))?(?<name>.+?)[, ]*(?:我们)?有(?:什么|哪些)(?<category>约定|要求|规定|决策|决定|偏好)$/u,
  /^(?:(?:我们)?(?:关于|对于|对|针对)|我的)?(?<name>.+?)的?(?<category>约定|要求|规定|决策|决定|偏好)(?:是什么|是哪些|有哪些)$/u,
  /^我们在(?<name>.+?)上(?:是)?怎么(?:定|规定|约定|决定)的$/u,
  /^(?<name>.+?)(?:是)?怎么(?:定|规定|约定|决定)的$/u,
  /^我(?<category>偏好)(?:什么|哪种|怎样的)(?<name>.+)$/u,
  /^(?:请)?(?:按|按照)(?:我们的)?(?:约定|规定|要求)(?:把|将)(?<name>.+?)(?:处理|调整|改)(?:一下|好)$/u,
]
const quotePairs = new Map([['「', '」'], ['“', '”'], ['"', '"'], ['《', '》']])
const policyKey = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

export function resolveNamedPolicy(query, { projectKey, now, lexicalSearch, allowed }) {
  if (!query || query.length > TOPIC_LIMIT + 32) return null
  const text = policyKey(query).replace(/^(?:请问|还记得|你还记得)\s*/u, '').replace(/[?？。!！]+$/u, '')
  let match
  for (const pattern of POLICY_REQUESTS) {
    match = pattern.exec(text)
    if (match) break
  }
  if (!match) return null
  const { category } = match.groups
  let name = match.groups.name.trim()
  if (quotePairs.has(name[0]) && quotePairs.get(name[0]) === name.at(-1)) name = name.slice(1, -1).trim()
  if (name.length < 2 || name.length > TOPIC_LIMIT || !/^[\p{L}\p{N}_. +#/-]+$/u.test(name)) return null
  const kind = category === '偏好' ? 'preference' : /^(?:决策|决定)$/u.test(category) ? 'decision' : null
  const projects = recallNamedProjectTerms(name)
  // Filter before taking two results: even a low-ranked duplicate prevents
  // the shortcut. Let normal recall handle ambiguities, notes and paraphrases.
  const hits = lexicalSearch(name, { projectKey, now, scopes: ['project', 'global'], statuses: ['active'],
    kinds: kind ? [kind] : ['decision', 'preference'], limit: 2, exactProbe: true,
    eligible: row => typeof row.topic === 'string' && policyKey(row.topic) === name,
    acceptRanked: record => allowed(record) && !conflictsRecallProject({ record }, projects),
  })
  return hits.length === 1 ? hits[0] : null
}

// A past task may still have a live record. Only recognize self-contained
// event questions here. An old configuration or a date uses normal time rules.
function pastWorkIntent(slots) {
  if (!slots.length || slots.length > 2 ||
      slots.some(s => s.detail || s.quantity || s.stateField || s.timeIntent.kind === 'as-of')) return null
  const [first, next] = slots
  const subject = first.query.replace(/^(?:上一次|上次|上回|那次|之前|此前|以前)(?:(?:这个|该|本)项目的?)?/u, '')
  if (!subject || subject === first.query || /旧版|原来|上一版|以前|当前|现在|之前|之后|当时|上周|去年|上个月|不要|无需|忽略|别提|\d{4}年/u.test(subject)) return null
  if (next) {
    const task = /^([\p{L}\d_-]{2,32}(?:任务|作业|实验|测试|演练|发布))的?(代号|编号|标识|名称)$/u.exec(subject)
    // Remove only the exact subject inserted by the query planner.
    const prefix = entityResidueForPart(first.query).replace(/\s+/gu, ' ').trim() + ' '
    const follow = next.query.startsWith(prefix) ? next.query.slice(prefix.length) : next.query
    const field = /^当时(?:我们)?(?:是)?(?:用|选|使用|采用|选用|选择)?(?:了|的)?(?:是)?(?:什么|哪种|哪个|哪套)?(模式|工具|方案|策略|模型|分支|环境)$/u.exec(follow)
    if (task && field) return { type: 'identity', topic: task[1], key: task[2], field: field[1] }
  }
  const issues = !next && /^([\p{L}\d_-]{2,32}?)的(?:([一二两三四五六七八九十\d]+)个|哪些)?(?:缺陷|故障|问题|错误|异常|漏洞)$/u.exec(subject)
  if (issues) return { type: 'issues', topic: issues[1], count: issues[2] }
  const file = /^([\p{L}\d_-]{2,32}?)(?:修改|修复|优化|重构|开发|调整)(?:时|任务)?(?:的)?(?:，)?(?:约定|要求)?(?:只能(?:修改|改动|改)|仅限(?:修改|改动|改)?|只改)(?:哪个|哪一个|哪份)(?:源)?文件$/u
    .exec(next ? subject + '，' + next.query : subject)
  return file ? { type: 'file', topic: file[1], split: Boolean(next) } : null
}

// A live episode is not a previous setting. Require one unambiguous project
// event, never splice attributes from independent search hits. If the page is
// incomplete or a superseded version exists, leave historical lookup intact.
export function resolvePastWork(slots, { root, store, projectKey, now, lexicalSearch, allowed }) {
  const intent = pastWorkIntent(slots)
  if (!intent) return null
  const { type, topic, key, field } = intent
  const limit = 40
  const search = (text, acceptRanked) => lexicalSearch(text, { projectKey, acceptRanked, scopes: ['project'],
    statuses: ['active', 'superseded'], includeExpired: true, now, limit })
  const projectTerms = recallNamedProjectTerms(topic)
  const named = search(topic, record => record.content.includes(topic) &&
    !conflictsRecallProject({ record }, projectTerms))
  if (named.length >= limit) return null
  if (named.some(h => h.record.status === 'superseded')) return null
  const current = named.filter(h => allowed(h.record) && isRecallSourceStatement(h.record.content))
  const only = hits => hits.length === 1 ? hits[0] : null
  if (type === 'identity') {
    const match = only(current.filter(h => h.record.content.includes(key)))
    if (!match) return null
    const clause = match.record.content.split(/[。！？?!；;\n]/u).find(s => s.includes(topic) && s.includes(key))
    if (!clause || /未定|未知|待定|不确定|取消|改为|改成|原来|之前|旧版|不是|并非|假设|可能/u.test(clause)) return null
    // Match adjacent fields only. A new subject after the comma owns its
    // own attributes, even if both tasks appear in the same sentence.
    const part = clause.slice(clause.indexOf(topic) + topic.length)
    const paired = new RegExp('^的?' + key + '(?:为|是|叫|[：:])\\s*[\\p{L}\\d_.-]+[，,、]\\s*(?:当时|使用的|采用的)?' +
      field + '(?:为|是|用|[：:])\\s*[\\p{L}\\d_-]+$', 'u')
    return paired.test(part.trim()) ? [match, match] : null
  }
  if (type === 'issues') {
    const issue = only(current.filter(({ record }) => record.kind === 'episode' &&
      (!intent.count || record.content.includes(intent.count + '个')) &&
      /(?:缺陷|故障|根因|错误|异常|漏洞).{0,12}(?:为|是|[：:])[^。！？]{3,}/u.test(record.content) &&
      !/未知|待查|待定|待确认|未确定|可能|尚未/u.test(record.content)))
    return issue ? [issue] : null
  }
  // File constraints can be in a second excerpt of the same user message.
  // Both sides must be live, granted and independently revalidated on delivery.
  const file = /(?:只(?:能)?(?:修改|改动|改)|仅限|直接改|修改范围)[^。！？\n]{0,50}?([\w./-]+\.[a-z0-9]{1,12})\b/iu
  const tasks = new Set(current.map(h => h.record.captureTaskId).filter(Boolean))
  if (!tasks.size) return null
  const files = search('文件 修改 仅限 直接改 只改', record => tasks.has(record.captureTaskId))
  if (files.length >= limit) return null
  const resolve = sourceResolver(root, store, projectKey, now)
  const verify = (hit, term) => {
    const check = { query: term, entityTerms: [term] }
    const quote = resolve(check, [hit])
    return quote && { ...quote, sourceCheck: check }
  }
  const denied = /不要|不得|禁止|不允许|无需|不能|别改|不可|不再|不是|未确认/u
  const pairs = []
  for (const target of files) {
    const { record } = target
    const path = file.exec(record.content)?.[1]
    if (!path || denied.test(record.content) || !allowed(record)) continue
    const fileQuote = verify(target, path)
    if (!fileQuote || denied.test(fileQuote.record.content) || file.exec(fileQuote.record.content)?.[1] !== path) continue
    for (const anchor of current) {
      if (anchor.record.captureTaskId !== record.captureTaskId) continue
      if (target.record.id === anchor.record.id) {
        if (!intent.split) pairs.push([fileQuote])
      } else if (intent.split) {
        const topicQuote = verify(anchor, topic)
        if (topicQuote?.sourceId === fileQuote.sourceId) pairs.push([topicQuote, fileQuote])
      }
    }
  }
  return only(pairs)
}

// An execution-mode prefix describes how to work. It cannot by itself join
// a new request to a previous task. Keep explicit policies and pinned rules.
export function taskTopicFilter(query) {
  const prefix = /^\s*(原速模式|不要加速|关闭加速|深入思考)[，,。；;！!\n]\s*/u.exec(query)
  if (!prefix) return null
  const body = query.slice(prefix[0].length)
  if (body.includes(prefix[1])) return null
  const generic = /^(?:修复|修好|修改|任务|调整|优化|实现|代码|本次|这次|项目|当前|执行|模式|工作|要求|开发|直接|检查|测试|问题|处理|保持|进行|重构)$/u
  const terms = new Set(recallSubjectTerms(body).filter(term => !generic.test(term)))
  if (!terms.size) return null
  return record => {
    if (record.pinned || !['fact', 'episode'].includes(record.kind) || !record.content.includes(prefix[1])) return true
    if (!/(?:任务|作业|实验|测试)(?:的)?(?:代号|编号|标识)/u.test(record.content)) return true
    return recallSubjectTerms(record.content.replaceAll(prefix[1], '')).some(term => terms.has(term))
  }
}
