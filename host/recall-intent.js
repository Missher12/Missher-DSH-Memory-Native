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
