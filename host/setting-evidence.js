// A unit is not a field. Keep the question side separate from the assertion
// side so that "等几秒再试" and "请求超时" cannot prove each other.
const fields = [
  ['retention', /保留|留存|(?:存[放储]?|留|放)(?:多久|多少天|几天)|追溯几天|查到多少天|(?:几天|多少天|多久).{0,8}(?:清|删|过期)/u,
    /(?:保留|存放|留存|保存)(?:期(?:限)?|时间|时长)?(?:固定)?(?:是|为|设为|设置为|:)?\s*(\d+\s*(?:天|日|周|个?月|年|小时))/u],
  ['clock', /几点|时间点|(?:何时|啥时|什么时候).{0,6}(?:跑|开始|启动|执行|拍)/u,
    /(?<!\d)((?:[01]?\d|2[0-3]):[0-5]\d)(?!\d)/u],
  ['port', /端口|几号口/u, /端口(?:号)?(?:设为|设置为|改为|是|为|:)?\s*(\d{1,5})(?![\d.])/u],
  ['timeout', /超时|(?:等|超过).{0,6}(?:没响应|放弃|断开)|请求.{0,6}等几秒/u,
    /超时(?:时间|时长)?(?:设为|设置为|改为|是|为|:)?\s*(\d+(?:\.\d+)?\s*(?:毫秒|秒|分钟|ms|s))/iu],
  ['interval', /重试间隔|重试.{0,5}(?:相隔|隔几秒|前.{0,4}等)|两次尝试|(?:等|隔|多久).{0,9}(?:再试|再跑|重试|尝试)/u,
    /(?:重试|尝试)(?:的)?间隔(?:时间)?(?:固定)?(?:设为|设置为|是|为|:)?\s*(\d+(?:\.\d+)?\s*(?:毫秒|秒|分钟|ms|s))/iu],
  ['heartbeat', /心跳.{0,8}(?:多久|间隔|几秒)|(?:多久|隔几秒).{0,10}心跳/u,
    /(?:心跳间隔(?:是|为|:)?\s*(\d+\s*(?:毫秒|秒|分钟))|每隔?\s*(\d+\s*(?:毫秒|秒|分钟)).{0,8}心跳)/u],
  ['attempts', /(?:重试|再试|再跑).{0,6}(?:上限|次数|几次|几回|多少次)|最多(?:能|可以)?(?:重试|再试|再跑)$/u,
    /(?:重试|再试)(?:次数)?(?:上限|最多)?(?:设为|是|为|:)?\s*(\d+\s*次)/u],
  ['parallelism', /并发|同时.{0,10}线程|工作线程/u,
    /(?:并发(?:工作)?线程数?(?:是|为|:)?\s*(\d+\s*个?)|(\d+\s*个)并发(?:工作)?线程)/u],
  ['compression', /压缩(?!分卷)|打包方式/u,
    /(?:压缩(?:算法|方式|格式)(?:是|为|:)?\s*([\w.-]+)|使用\s*([\w.-]+)\s*压缩)/iu],
  ['volume', /分卷|单卷|拆成几份/u,
    /分卷(?:阈值|大小|上限)?(?:是|为|:)?\s*(\d+(?:\.\d+)?\s*[kmgt]i?b)/iu],
  ['directory', /目录|文件夹/u,
    /(?:同步|存储|输出|保存)(?:目录|文件夹)(?:名|名称)?(?:是|为|叫|:)\s*([^\s，,。;；]+)/u],
  ['suffix', /后缀|文件名.{0,6}结尾|冲突.{0,8}收尾/u, /后缀(?:名)?(?:为|是|:)\s*(\.[\w.-]*\w)/u],
  ['rollback', /(?:回滚|撤回).{0,12}命令/u, /回滚命令(?:为|是|:)\s*([\w./-]+)/u],
  ['build', /构建工具|(?:构建|打包).{0,8}版本/u, /使用\s*([a-z][\w.-]*\s+v?\d+\.\d+(?:\.\d+)?)\s*构建/iu],
  ['height', /(?:控件|按钮|设置项).{0,9}(?:多高|高度)/u, /(?:控件|按钮).{0,4}高度.{0,6}?(\d+\s*px)/iu],
  ['outer-radius', /外(?:面)?圆角/u, /外圆角(?:是|为|:)?\s*(\d+\s*px)/iu],
  ['back-key', /(?:子页|详情).{0,12}(?:键盘|按.{0,4}键).{0,6}(?:退|返)/u, /(?:子页|详情).{0,8}(esc(?:ape)?)\s*返回/iu],
  ['focus', /(?:详情|返回|退出来).{0,8}(?:光标|焦点)/u, /焦点(?:还给|回到|归还给|返回)([^，,。；;]+)/u],
  ['navigation', /(?:高级设置|不常用.{0,6}设置).{0,8}(?:放|在哪|展示|进入)/u, /高级设置.{0,8}(二级页(?:面)?|子页(?:面)?)/u],
  ['selection', /选中.{0,10}(?:描边|边框).{0,10}色/u, /选中.{0,5}(?:描边|边框).{0,8}?([\p{Script=Han}]{2,10}色)/u],
  ['control', /(?:两个选项|二选一).{0,16}(?:控件|控制)/u, /(?:二选一|两个选项).{0,10}?((?:紧凑)?分段控[件制])/u],
  ['feedback', /保存.{0,5}(?:反馈|提示).{0,6}哪/u, /保存.{0,18}?([左右][上下]角)提示/u],
]

const uncertain = /不是|并非|不(?:再|应|要|用|采用|使用|允许)|无(?:需|法确认)|取消|停用|否决|并未|未(?:定|决|确定|确认|敲定|设置|生效|通过|采用)|没(?:有)?(?:确定|确认|敲定|采用|启用)|待(?:定|确认|核实|评估)|尚未|讨论|备选|候选|提议|拟定|建议|(?<!新|现行|既定|执行|备份)计划|打算|暂定|预计|考虑|可能|或许|也许|假设|如果|示例|[?？]/u
const previous = /之前|曾经|原来|原先|先前|此前|上次|过去|旧(?:的|版|端口|配置|设置|方案|值)|原(?:端口|定)/u
const durationLabel = /超时|重试|尝试|心跳|延迟|间隔|耗时|轮询|冷却|健康(?:检查|状态)|退避|相隔|并发|工作线程|每隔?\s*\d+\s*(?:毫秒|秒|分钟)/u
const durationFields = {
  timeout: /超时|逾时|未响应/u,
  interval: /重试.{0,5}(?:间隔|相隔|退避)|(?:间隔|等|每隔?).{0,10}(?:再试|重试|重新尝试)/u,
  attempts: /(?:重试|尝试|再试).{0,10}(?:次|回)/u,
  heartbeat: /心跳/u,
}

// An explicit qualifier is part of the requested setting. Never infer a
// protocol or deployment from a bare number. A generic run time may describe
// a start, but an explicit end time cannot do so.
const environments = [/测试(?:环境|服|集群)/u, /生产(?:环境|服|集群)|正式环境|线上/u, /开发环境|开发服/u, /预发布(?:环境|服)?/u]
const portQualifiers = [
  [/对内|内网|内部/u, /对外|公网|外网/u, /管理|控制台/u],
  [/https/iu, /http(?!s)/iu], [/tcp/iu, /udp/iu],
]
// Keep the assignment connected to its own value. Do not jump over a
// second subject, a negation, or a proposal to reach the next number.
const portAssignment = /(?:默认|目前|当前|现在|现已|已经?)?(?:(?:从|由)\s*\d{1,5}\s*)?(?:固定为|调整为|改成|改到了?|确定为|定为|设置?[为成]|配置为|改为|使用(?:的是)?|(?:开放|开启)在?|为|是|在|:|=)/u
const nonPortSuffix = /\d|\s*(?:[.:\-/]\s*\d|(?:\/\s*)?(?:[年月日天周秒次时分毫个%]|小时|(?:ms|s|[kmg]i?b)\b))/u
const portNumber = new RegExp(
  '(?:监听|对外|对内|内网|公网|外网|管理|控制台|端口号?)\\s*(?:' + portAssignment.source +
  '\\s*)?(?:(?:tcp|udp)\\s+)?(\\d+)(?!' + nonPortSuffix.source + ')', 'iu')
const cadence = [/每天|每日|每晚|每早/u, /每周|每星期/u, /每月/u]
const ends = /结束|停止|关停|完成/u
const withdrawn = /作废|撤销|撤回|废弃|废止|弃用|已失效|已下线|未开放|已关闭|(?:并不|没有|未曾?|不)(?:保留|留存|保存|存放|监听|开放)/u
const outdated = text => uncertain.test(text) || previous.test(text) || withdrawn.test(text)

// A socket can be specified without the word “端口”. Only infer that field
// from an explicit listener in the same subject clause, never a bare number.
export function statesPortValue(clause, ask) {
  if (outdated(clause) || wrongQualifier('port', ask, clause)) return false
  const match = portNumber.exec(clause.normalize('NFKC'))
  return Boolean(match && /^(?:监听|端口)/u.test(match[0]) && Number(match[1]) >= 1 && Number(match[1]) <= 65535)
}

// A comma may change the owner without repeating a known object type,
// e.g. “快照已启用，账单每天 04:20 执行”. Adverbs do not change the owner.
export function startsOtherSchedule(clause) {
  if (/(?:报表|日报|周报|月报)/u.test(clause)) return true
  if (!/(?:[01]?\d|2[0-3])[:：][0-5]\d|[一二三四五六七八九十\d]+点/u.test(clause)) return false
  const prefix = /^\s*([\p{L}\p{N}_-]{2,20}?)(?:也|则|同样|均|都)?每(?:日|天|早|晚|周|月)/u.exec(clause)?.[1]
  return Boolean(prefix && !/^(?:实际|目前|现在|当前|默认|仍然|固定|定于|改为|调整为|原来|计划|预计|建议|定时|自动|要求|需要|安排在|设置为|时间为|执行时间为|运行时间为)$/u.test(prefix))
}

// A qualifier in a neighbouring clause cannot prove the requested value.
// Remove only explicitly different alternatives. Keep unqualified fragments,
// including a final "已废弃", attached to their statement.
function relevantSetting(field, ask, text) {
  if (!/[,，]/u.test(text)) return text
  if (field[0] === 'retention') {
    const changed = /[,，]\s*(?:现已?|已经|目前已?|已)?(?:改为|调整为|改成|更改为)(.+)$/u.exec(text)
    if (changed && field[2].exec(changed[1])?.index === 0 &&
        !/假如|如果|计划|建议|可能|拟定|考虑|提议|是否|待定|预计|暂定/u.test(text)) return changed[1]
  }
  if (field[0] !== 'port' || !ask) return text
  const groups = [environments, ...portQualifiers].filter(group => group.some(term => term.test(ask)))
  if (!groups.length) return text
  const filtered = text.split(/[,，]/u).filter(part => !groups.some(group =>
    group.some(term => term.test(part)) && !group.some(term => term.test(ask) && term.test(part)))).join('，')
  return field[2].test(text) && !field[2].test(filtered) ? null : filtered
}

function wrongQualifier(field, ask, clause) {
  const mismatch = group => group.some(term => term.test(ask) && !term.test(clause))
  if (mismatch(environments)) return true
  if (field === 'port') return portQualifiers.some(mismatch) ||
    /监听/u.test(ask) && !/管理|控制台/u.test(ask) && /管理|控制台/u.test(clause)
  if (field === 'clock') return mismatch(cadence) || ends.test(ask) !== ends.test(clause)
  return false
}

export function settingField(text) {
  if (!text || text.length > 100 || !/\p{Script=Han}/u.test(text)) return null
  let field = null
  for (const entry of fields) {
    if (!entry[1].test(text)) continue
    if (field !== null) return null
    field = entry
  }
  return field
}

// An explicit denial or proposal must not be promoted by lexical, vector or
// model selection. Keep temporal, multi-part and unrelated clauses separate.
export function incompatibleSetting(field, text, ask) {
  if (!field || !text) return false
  if (field[0] === 'port') text = text.normalize('NFKC')
  text = relevantSetting(field, ask, text)
  if (text === null) return true
  const [name] = field
  const expected = durationFields[name]
  if (expected && durationLabel.test(text) && !expected.test(text)) return true
  if (name === 'attempts' && /重试间隔/u.test(text) && !/\d+\s*次/u.test(text)) return true
  if (name === 'port') {
    // Free text, like a structured setting, must bind a port to the requested
    // interface. A timestamp or a second service's port is not its value.
    if (ask && text.includes(':')) {
      const header = statement.exec(text)
      const subject = labelledSubject(header)
      if (subject && ask.includes(header[1] + header[2]) && !ask.includes(subject[1] + subject[2])) return true
    }
    const port = portNumber.exec(text)?.[1]
    if (ask && /几号口|端口(?:号)?(?:是?多少|几号|是(?:哪|什么)|[?？]?$)|(?:哪个|什么)端口/u.test(ask) &&
        (!port || wrongQualifier(name, ask, text))) return true
    if (port && (Number(port) < 1 || Number(port) > 65535)) return true
    if (!port && /端口\D{0,6}\d{6,}/u.test(text)) return true
  }
  if (ask && text.includes('计划的')) {
    const subject = namedPlan.exec(text)?.[1]
    if (subject && ask.toLowerCase().includes(subject.toLowerCase() + '的')) text = text.slice(subject.length)
  }
  if (!outdated(text)) return false
  const statements = text.split(/[。；;！!\n]/u)
  return !statements.some(part => !outdated(part) && field[2].test(part))
}

// Only bind concrete, single-object settings. "归档" and "快照" are distinct,
// even if the current project happens to have just one of them indexed.
const objectTypes = '方案快照|报表|日报|周报|月报|部署服务|入口服务|审计日志|部署目录|数据库(?:备份|快照|归档)?|证书|网关|快照|备份|归档|存档|日志|队列|笔记|插件|缓存|服务|路由器|仓库|任务'
const statement = new RegExp('^(?:当前|现行|本次|确认)?([\\p{Script=Han}a-z0-9_-]{2,16}?)(?:项目|工程)?的?(' + objectTypes + ')(.+)$', 'iu')
// Only an explicit possessive, e.g. 珊瑚计划的归档, identifies a plan
// as the owner. Do not discard tentative wording in the value clause.
const namedPlan = new RegExp('^([\\p{Script=Han}a-z0-9_-]{2,14}计划)的(?=' + objectTypes + ')', 'iu')
const kindInQuestion = new RegExp(objectTypes, 'u')
const genericLead = new RegExp('^(?:' + objectTypes +
  '|每天|每日|每晚|每周|每月|当前|目前|现有|现在|默认|这个|那个|上次|我们的|我的|该项目|本地|项目|重试|请求超时|工作线程|并发|监听|端口|超时|目录|冲突|分卷|压缩)', 'u')
const scopeChange = new RegExp('(?:，|,|、|而|但是?|改用|换成|和|与|以及)\\s*[\\p{L}\\p{N}]{0,16}(?:代理|' + objectTypes + ')', 'u')
const multiOrNonValue = /分别|各(?:是|有)|多少种|哪些|是否|为什么|原因|为何|对比|区别|还是|或者|以及|和|与|、|；|;|不再|不要|假设|假如|能不能|修改|下次|计划|建议|上次|当初|最初|旧版|原来|之前|最早|改成|要不要|示例|目前有几/u
const left = /^(?:请问(?:一下)?|还记得|你还记得|麻烦查一下|帮我查一下|我想知道|查一下)?(?:我要|我想)?(?:(?:凌晨|早上|晚上)?几点(?:会)?(?:做|跑|启动|执行)|连到|连接|在|连|放|关于)?\s*/u
const right = /^(?:$|[\s,，的这那里要能用是有每已会到后从当一做想该再设给需上中下]|默认|一般|失败|出错|处理|请求|同时|最多|最长|间隔|隔|两次|重试|超时|端口|监听|并发|工作|文件|自动|外|打包|构建|压缩|分卷|单卷|碰到|冲突|同步|调|保留|存|留|执行|运行|每天|子页|分段|退|详情|选中|改完|保存|设置|回滚|对外|目前|当前|定时|发布|高级|控件|按钮|如何|怎么|几|多|什么|哪个)/u

export function settingRequest(query) {
  if (!query || query.length > 100) return null
  if (multiOrNonValue.test(query)) {
    const title = namedPlan.exec(query.replace(left, '').replace(/^(?:本|这个|当前|该)(?:项目|工程)的?\s*/u, ''))?.[1]
    if (!title || multiOrNonValue.test(query.replace(title, title.slice(0, -2)))) return null
  }
  const text = query.normalize('NFKC').toLowerCase().trim()
  const pieces = text.split(',')
  if (pieces.length > 1) {
    const [before, after] = pieces
    if (pieces.length !== 2 || kindInQuestion.test(after) || /谁|几|什么|哪|怎么|多久/u.test(before)) return null
    if (settingField(before) && !/^(?:是)?(?:每份|每卷|单份)?(?:多大|多少|多久|几点)(?:呢|呀|来着)?$/u.test(after)) return null
  }
  const field = settingField(text)
  if (!field) return null
  const head = text.replace(left, '').replace(/^(?:本|这个|当前|该)(?:项目|工程)的?\s*/u, '')
  // Search an actual name posting, not every record mentioning the unit.
  const probe = /^(?:\p{Script=Han}{2}|[a-z][a-z0-9_-]+)/u.exec(head)?.[0]
  if (!probe || genericLead.test(head)) return null
  return { field, head, probe }
}

function owns(request, name, type) {
  if (!request.head.startsWith(name)) return false
  const tail = request.head.slice(name.length).replace(/^(?:项目|工程)?的?\s*/u, '')
  const match = kindInQuestion.exec(tail)
  const kind = match?.[0]
  if (kind && match.index && !/^(?:[这那](?:个|套|份|批|台|边|项|条|组)|定时|后台|的|\s)+$/u.test(tail.slice(0, match.index))) return false
  if (kind && /^(?:的)?(?:证书|数据库|网关|备份|归档|快照|队列|插件)/u.test(tail.slice(match.index + kind.length))) return false
  if (kind && kind !== type) {
    if (kind === '任务' && type === '队列' && /失败|出错/u.test(tail)) return true
    if (kind === '入口服务' && type === '网关') return true
    if (kind !== '服务' || !/^(?:部署服务|网关)$/u.test(type)) return false
  }
  return Boolean(kind) || right.test(tail)
}

// “部署笔记：甲方网关…” identifies the note and then the actual subject.
// A bare note setting (“交接笔记：保留 30 天”) still belongs to the note.
function labelledSubject(match) {
  if (!match || !/^(?:笔记|日志|审计日志)$/u.test(match[2]) || !match[3].startsWith(':')) return null
  return statement.exec(match[3].slice(1).trimStart())
}

function inspectSetting(request, record) {
  if (!['decision', 'fact', 'preference'].includes(record.kind) || record.content.length > 200) return null
  const text = record.content.normalize('NFKC').trim().replace(/[。.]+$/u, '')
  const header = statement.exec(text)
  const match = labelledSubject(header) ?? header
  if (!match || /[。;；!！\n]/u.test(text) || scopeChange.test(text)) return null
  const [, label, type, body] = match
  const name = label.toLowerCase()
  const field = request.field
  if (field[0] === 'clock' && body.includes(',') && body.split(',').slice(1).some(startsOtherSchedule)) return null
  const ask = request.head.slice(name.length)
  const clause = relevantSetting(field, ask, body)
  if (clause === null) return false
  const value = field[2].exec(clause)?.slice(1).find(Boolean)
  const same = owns(request, name, type)
  if (!same || incompatibleSetting(field, clause) || wrongQualifier(field[0], ask, clause)) return false
  if (!value) return fields.some(entry => entry !== field && entry[2].test(clause)) ? false : null
  // Avoid shortening statements into other claims, especially stale proposals.
  if (outdated(clause) || /历史|可选|改成|改为|调整为/u.test(clause)) return null
  return { subject: name + type, value }
}

// Null means the ordinary source/knowledge/semantic routes must still decide.
export function contradictsSetting(request, record) {
  return Boolean(request) && inspectSetting(request, record) === false
}

function comparableValue(field, value) {
  const text = value.normalize('NFKC').replace(/\s+/gu, '')
  if (field === 'clock') return text.replace(/^0(?=\d:)/u, '')
  if (field === 'retention') return text.replace(/日$/u, '天').replace(/个月$/u, '月')
  if (field === 'timeout' || field === 'interval') {
    const [, amount, unit] = /^(\d+(?:\.\d+)?)(.+)$/u.exec(text.toLowerCase())
    const scale = { 毫秒: 1, ms: 1, 秒: 1000, s: 1000, 分钟: 60000 }[unit]
    if (scale) return String(Number(amount) * scale)
  }
  return text
}

export function resolveNamedSetting(request, { projectKey, now, lexicalSearch, allowed }) {
  if (!request) return null
  const proofs = new Map()
  const limit = 40
  const hits = lexicalSearch(request.probe, {
    projectKey, now, kinds: ['fact', 'decision', 'preference'], statuses: ['active'], scopes: ['project', 'global'],
    limit, exactProbe: true, acceptRanked(record) {
      const proof = inspectSetting(request, record)
      if (!proof || !allowed(record)) return false
      proofs.set(record.id, proof)
      return true
    },
  })
  if (!hits.length || hits.length >= limit) return null
  const field = request.field[0]
  const values = new Map()
  let subject
  for (const hit of hits) {
    const proof = proofs.get(hit.record.id)
    if (!proof || subject && subject !== proof.subject) return null
    subject = proof.subject
    const key = comparableValue(field, proof.value)
    if (!values.has(key)) values.set(key, { hit, key, value: proof.value, quote: hit.record.content })
  }
  const entries = [...values.values()]
  return { hits: entries.map(entry => entry.hit), entries }
}

const ownerPart = new RegExp('^([\\p{L}\\d_-]{2,16}?)(' + objectTypes + ')的?\\s*(.*)$', 'u')
const countedOwners = new RegExp('^([\\p{L}\\d_-]{2,12}?)([两二三四五六七八九十]|\\d+)(?:个|台|组|套|条|份)(' + objectTypes + ')(?:用)?的?(.+)$', 'u')
const portPart = /^(对外|对内|内网|外网|公网|管理|生产环境|测试环境|开发环境|预发布环境|https?|tcp|udp)\s*((?:监听)?端口.*)?$/iu
const bareAttribute = /^(?:失败后?)?(?:请求超时|监听端口|端口|超时|并发|工作线程|重试|分卷|压缩|冲突副本|回滚命令|构建工具|同步目录|保留|等待|每(?:天|周|月|日|晚)几点)/u

// Fill only an explicitly missing part. Stop inheriting at an unrelated
// clause and switch owners as soon as another one appears.
export function bindSettingParts(parts) {
  const last = parts.at(-1)
  const group = countedOwners.exec(last)
  if (group && settingField(group[4])) {
    const count = Number(group[2]) || '零一二三四五六七八九十'.indexOf(group[2].replace('两', '二'))
    const names = [...parts.slice(0, -1), group[1]]
    if (count === names.length && names.every(name => /^[\p{L}\d_-]{2,12}$/u.test(name) && !kindInQuestion.test(name))) {
      return names.map(name => name + group[3] + group[4].replace(/^(?:分别|各自?)/u, ''))
    }
  }
  const first = ownerPart.exec(parts[0])
  if (!first) return parts
  const owner = first[1] + first[2]
  if (parts.length === 2 && !first[3]) {
    const second = ownerPart.exec(last)
    if (second && settingField(second[3])) return [owner + second[3], last]
    const sibling = /^(归档|备份|快照|日志)(?:分别|各自?)(.+)$/u.exec(last)
    if (sibling && settingField(sibling[2])) return [owner + sibling[2], first[1] + sibling[1] + sibling[2]]
  }
  const ports = [first[3], ...parts.slice(1)].map(text => portPart.exec(text))
  if (ports.at(-1)?.[2] && ports.every(Boolean)) {
    return ports.map(match => owner + match[1] + (match[2] ?? ports.at(-1)[2]))
  }
  let inherited
  return parts.map(part => {
    const explicit = ownerPart.exec(part)
    if (explicit) inherited = settingField(explicit[3]) ? explicit[1] + explicit[2] : null
    else if (inherited && bareAttribute.test(part) && settingField(part)) return inherited + part
    else inherited = null
    return part
  })
}
