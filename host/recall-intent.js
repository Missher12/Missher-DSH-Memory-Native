// Parse only the retrieval copy. The original drives privacy, permissions,
// turn identity, user instructions and extraction. Ambiguous clauses survive.
const INSTRUCTION = /^(?:请(?:你)?|帮我|麻烦(?:你)?|先|再|然后|接着|继续|顺便|\s)*(?:调整|更新|修复|修正|校对|删除|删掉|优化|收紧|补齐|加上|新增|增加|改成|改为|对齐|缩小|移除|更换|统一|精简|完成|执行|提交|不要提交|别动|别改|改一下|改布局|补空状态|检查.{0,30}会不会|保留(?:左|右|当前页面|原有布局|导航|菜单|侧栏|顶部|底部)|给.+(?:补|加|做)|把.+(?:改|做|换|调|移动|放到|移到)|让.+(?:更|能|可以)|.{1,16}(?:要能|统一对齐|保持不变|不要改|不要动))/u
const LOOKUP = /[?？]|什么|哪|谁|何时|何地|为何|为什么|怎么|如何|多少|多久|几(?:次|点|天|个|号)|是否|(?:上次|之前|此前|以前|原来|现有|历史|旧版|现在|当前|约定|惯例|偏好|规则|规范|记得|确认过|记忆|提到过)|(?:端口|时长|超时|密码|密钥|版本号|保留期|限额|上限|阈值|负责人|默认值|依赖|同步目录)/u
const ORDER = /^(?:请|在|先|正式|开始)*(?:提交|改动|修改|更新|编写|写入|填写|填入|发布|开始|执行|运行|部署|回答|操作|动手|开工|联调|打包|上线|交付)[^，,。；;？?\n]{0,24}?之?前(?=$|[，,：:\s]|(?:请|先|帮我|确认|查|核对))/u
const FOLLOW = /^(?:请|继续|照着|就|先)*(?:按(?:照)?|沿用|遵循|根据|依照|照)(?:我们)?(?:之前|此前|上次|原来)(?:的)?(?:约定(?:好)?|确认过|定好|定下|确定|设定|决定|说好)(?:的)?/u
const ASK = /^(?:请(?:你)?|帮我|先|再|麻烦|现在请)*(?:查(?:一下|查|询|看)?|核对(?:一下)?|确认(?:一下)?|告诉我|回忆(?:一下)?|查证(?:一下)?)(?=.{2})/u
const DESTINATION = /^(?:请|帮我|麻烦|先)*(?:把|将)(.+?)(?:补(?:充)?(?:到|进|入)|写(?:到|进|入)|填(?:到|入|进)|加(?:到|入|进)|更新到|同步到)(?:.*(?:文档|说明|文件|手册|配置|表格|清单|报告|README|笔记))$/iu
const DOCUMENT = /^(?:请|帮我|麻烦|先)*(?:在|给)?(?:.{0,12}?(?:文档|手册|说明|报告|清单|表格|README|笔记))(?:中|里|内|上)?(?:注明|写明|补上|补充|列出|标明|填上|写上|记录)(.+)$/iu
const EXCLUDED = /^(?:请|这次|本次|先|暂时)*(?:不(?:要|再)?|别|无需|请勿)(?:提到|引用|提及|使用|沿用|写入|列出|包含)/u
const NUMBER = /^(?:[-*•]|\d{1,4}[、.）)])\s*/u

export function focusRecall(value) {
  const text=String(value ?? '')
  if (!/[\u3400-\u9fff]/u.test(text)) return { text, actions:0, actionOnly:false, excluded:false }
  const keep=[], actions=[]
  let changed=false, excluded=false, follows=false
  for (const part of text.split(/[，,；;。\n]+/u)) {
    const clause=part.trim()
    if (!clause) continue
    const clean=clause.replace(NUMBER,'')
    const order=clean.match(ORDER)
    const follow=clean.match(FOLLOW)
    if (EXCLUDED.test(clean) && !/[?？]|为什么|如何|怎么办/u.test(clean)) {
      excluded=true; changed=true; continue
    }
    let topic=clean
    if (order || follow) {
      topic=topic.slice((order||follow)[0].length).replace(/^[：:\s]+/u,'')
      follows ||= Boolean(follow)
      changed=true
      if (!topic) continue
      if (follow) topic=topic.replace(/(?:更新|修改|填写|补全|编写|写入)(?:部署|项目|配置)?(?:文档|手册|说明|文件)$/u,'')
    }
    const object=topic.match(DESTINATION)?.[1] ?? topic.match(DOCUMENT)?.[1]
    if (object) {
      topic=object.replace(/^(?:之前|原来|上次)(?:设定|约定|定好)的/u,'')
      changed=true
    } else if (ASK.test(topic) && LOOKUP.test(topic)) {
      topic=topic.replace(ASK,'')
      changed=true
    } else if (INSTRUCTION.test(topic) && !LOOKUP.test(topic)) {
      actions.push(topic)
      continue
    }
    if (topic) keep.push(topic===clean ? clause : topic)
  }
  if (!actions.length && !changed) return { text, actions:0, actionOnly:false, excluded:false }
  // Never join negative-only directives into an affirmative search. A pure
  // work list gets one contextual lookup, not one evidence request per verb.
  const actionOnly=!keep.length && actions.length>0
  return { text:actionOnly?actions.join(' '):keep.join('，'), actions:actions.length, actionOnly, excluded, follows }
}

const RECALL_QUESTION_PATTERN = /[？?]|(?:什么|哪(?:个|些|种|款)?|谁|何时|何地|何原因|为何|为什么|怎么|如何|多少|多久|几(?:个|次|天|秒|号|年)?|几点|是否|what\s|which\s|who\s|when\s|where\s|why\s|how\s)/iu

export function isRecallQuestion(query) {
  return RECALL_QUESTION_PATTERN.test(String(query ?? ''))
}

// Remove only a handoff summary from the retrieval copy. Keep the actual user
// message intact for policy checks, the main model, capture and the next turn.
const CODE = /代码|源码|程序|模块|插件|组件|前端|后端|接口|脚本|函数|算法|单测|单元测试|测试用例|编译|仓库|页面|缓存|报错|崩溃|依赖|(?:src|tests?)\/|\.(?:[cm]?[jt]sx?|py|go|rs|swift|vue|java|cpp|css|html)\b|\b(?:code|api|bug|tests?|repo|function|module)\b/iu
const EDIT = /修复|修好|修正|修改|改下|改一下|直接改|改代码|优化|开发|实现|重构|编写|新增|补齐|调整|更新|适配|加个|\b(?:fix|implement|refactor|update|edit|patch|add)\b/iu
const HISTORY = /记忆|记得|回忆|之前|以前|以往|上次|上回|上周|上月|昨天|昨日|前天|当时|历史|曾经|过去|此前|先前|原来|原先|旧版|上版|照旧|最初|当初|上个版本|上一版|那次|上轮|上一轮|前面|说过|提过|约定|商定|定过|定好|决定|决策|偏好|习惯|喜欢|沿用|追溯|我们|我的|会话|对话记录|\b(?:history|recall|remember|before|previous(?:ly)?|last|prior|yesterday|our|my|preferences?|agreed)\b/iu
const REPORT = /(?:(?:最后|完成后|[修改做写]完(?:以)?后?|修复后|修改后|测试后|跑完测试后?)[，,：:\s]*|(?=(?:请)?(?:告诉我|说明|总结)(?:这次|本轮)))(?:请|再)?(?:简要|简单|简短)?(?:告诉我|说明|说说|汇报|总结|列出|反馈)(?:一下)?(?:你|本轮|这次)?(?:都)?(?:修改|修复|改|做|写)了(?:什么|哪些(?:改动|修改|地方|内容|文件|变化))(?:(?:和|以及|[、，,]\s*)(?:测试结果|(?:跑|运行|执行|做)了哪些(?:测试|验证|检查)))?[?？]?(?=$|[，,。；;！!\n])/u
const EN_REPORT = /\b(?:summari[sz]e|report|tell me|explain|describe) what (?:changed|you (?:changed|fixed|did))(?: and (?:(?:the )?test results|(?:which|what) tests you ran))?[.?]?(?=$|[\s,;])/iu
const REVIEW = /(?:哪里|哪儿|哪些地方|什么地方)(?:有|存在|出了)(?:问题|错误|bug)[?？]?(?=$|[，,。；;！!\n])/iu

export function localCodeQuery(query) {
  if (typeof query !== 'string' || !CODE.test(query)) return null
  // The plugin name by itself is not a reference to a past conversation.
  if (HISTORY.test(query.replaceAll('记忆插件', '插件'))) return null
  const rest = query.replace(REPORT, '').replace(EN_REPORT, '')
  if (EDIT.test(rest)) return isRecallQuestion(rest) ? null : rest
  if (/只看|只查|只分析|先看|检查|审查/u.test(query) && !isRecallQuestion(query.replace(REVIEW, ''))) return query
  return null
}

// New commitments may benefit from context, but need no answer from the
// vector model. Leave ambiguous instructions and mixed lookups on the full path.
const COMMITMENT = /(?:^|[。！；;\n])\s*(?:(?:我们|我|本项目|团队)(?:现在|已经|已|正式)?(?:决定|确定|规定|约定)|(?:从现在起|今后|以后|请记住|请记下)|(?:we(?:'ve| have)? decided|i(?:'ve| have)? decided|from now on|please remember that)\b)/iu
const PRIOR_CONTEXT = /记得|回忆|之前|以前|以往|此前|先前|上(?:次|回|轮|周|月)|上一轮|昨天|昨日|前天|当时|过去|历史|曾经|原来|原先|旧版|沿用|照旧|提过|说过|查证|查询|查找|核对|告诉我|对比|对照|比较|是否|[吗么]|\b(?:recall|previous(?:ly)?|earlier|prior|last|history|yesterday|compare|check|tell me)\b/iu

export function newCommitment(query) {
  return COMMITMENT.test(query) && !PRIOR_CONTEXT.test(query) && !isRecallQuestion(query)
}

// A terse noun phrase can be a lookup even without a question mark. Accept
// only explicit actions, including formatting instructions for supplied text.
const FORMAT = /^(?:请你?|帮我|麻烦你?)?(?:先|再)?(?:整理|排版|润色|改写|(?:把|将|为).{1,60}(?:整理|排版|润色|改写|列出|分组|排序))/u
export function standaloneInstruction(query, intent) {
  if (HISTORY.test(query) || PRIOR_CONTEXT.test(query) || LOOKUP.test(query) || intent.excluded) return false
  if (intent.actionOnly) return true
  const clauses = query.split(/[，,；;。\n]+/u).map(part => part.trim()).filter(Boolean)
  return clauses.length > 0 && clauses.every(part => FORMAT.test(part))
}
