import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { projectIdentity, scopePaths } from '../host/paths.js'
import { buildRecord } from '../host/records.js'
import { recallQueryPlan, recallTimeIntent } from '../host/recall.js'

function fixture(t, history = true) {
  const root = mkdtempSync(join(tmpdir(), 'memory-intents-')), dataDir = join(root, 'data')
  const cwd = join(root, 'workspace'), projectKey = projectIdentity(cwd).key
  const paths = scopePaths(dataDir, 'project', projectKey)
  mkdirSync(paths.dir, { recursive: true })
  const now = Date.now()
  const records = ['网关监听端口是 4731。', '网关请求超时设为 37 秒。', '网关监听端口是 8527。', '网关请求超时设为 63 秒。']
    .slice(0, history ? 4 : 2).map((content,i) => ({
      ...buildRecord({ content, scope: 'project', projectKey, confidence: .93, kind: 'fact' },
        { id:'mem_intent_'+i, now }).record, status: i<2 ? 'active' : 'superseded',
      validFrom:now-(i<2?1:14)*86400000, validTo:i<2?null:now-86400000 }))
  writeFileSync(paths.file, records.map(row=>JSON.stringify(row)).join('\n')+'\n')
  const hooks={}, dispose=[], trace=[]
  apply({ get:()=>undefined, on:(k,v)=>{hooks[k]=v;return ()=>{}},effect:f=>{const d=f();if(d)dispose.push(d)},
    logger:{warn(){},debug(){},info(){}} }, {dataDir, capture:{enabled:false}, inject:{maxTokens:5000},
    maintenance:{enabled:false},obsidian:{autoSync:false}},{semantic:{enabled:false,allowDownload:false},recallObserver:e=>trace.push(e)})
  t.after(()=>{for(const d of dispose.reverse())d();rmSync(root,{recursive:true,force:true})})
  let i=0
  return async text=>{
    const session={id:'s'+(++i),header:{cwd}}
    const messages=[{role:'user',seq:1,id:'u'+i,source:{kind:'user'},content:[{type:'text',text}]}]
    trace.length=0
    const d=await hooks['agent/pre-step']({agent:{session},messages},async()=>({kind:'enter',messages}))
    assert.equal(d.messages.find(m=>m.role==='user' && m.id==='u'+i).content[0].text,text)
    const block=d.messages.filter(m=>m.source?.plugin==='dsh-memory').flatMap(m=>m.content.map(x=>x.text)).join('\n')
    return {values:['4731','37 秒','8527','63 秒'].filter(v=>block.includes(v)), searches:trace.filter(e=>e.phase==='search').length}
  }
}
for(const hasOld of [true,false]) test('ordering an action does not change the effective period, old='+hasOld, async t=>{
  const run=fixture(t,hasOld)
  for(const action of ['提交改动','更新文档','填入配置','发布版本','开始联调','执行检查']) for(const suffix of ['前','之前']) {
    const q=action+suffix+'，网关端口和网关超时分别是多少？'
    assert.deepEqual((await run(q)).values,['4731','37 秒'],q)
    assert.equal(recallTimeIntent(q).kind,'current')
  }
  assert.deepEqual((await run('按之前约定的网关监听端口更新部署文档。')).values,['4731'])
  assert.deepEqual((await run('之前的网关监听端口是多少？')).values,hasOld?['8527']:[])
  assert.deepEqual((await run('网关端口以前是多少，现在是多少？')).values,hasOld?['4731','8527']:['4731'])
  assert.equal(recallTimeIntent('项目迁移之前的端口是多少？').kind,'history')
  assert.equal(recallTimeIntent('三天前网关端口是多少？').kind,'as-of')
})
test('imperative and interrogative forms keep the same attributes',async t=>{
  const run=fixture(t)
  for(const q of ['请把网关端口和网关超时补到部署文档','请在文档中注明网关端口和网关超时。','按之前的约定更新文档，网关端口和网关超时分别是多少？',
    '更新部署文档之前，先查一下网关端口和网关超时分别是多少？','请先查网关端口和网关超时分别是多少？']) {
    assert.deepEqual((await run(q)).values,['4731','37 秒'],q)
  }
  assert.deepEqual((await run('更新部署文档，不要提到网关端口。')).values,[])
})
test('layout commands do not consume question slots in any position',async t=>{
  const run=fixture(t)
  const tasks=['保留左侧导航','给搜索框补空状态','对齐右侧的操作按钮','删掉设置页多余的副标题','表格在手机上要能换行','收紧顶部的间距',
    '把确认弹窗做小一点','修复浅色主题的分隔线','让键盘焦点更清楚','加上加载中的提示','检查长路径会不会被遮挡','别动后端接口']
  for(const list of [tasks,Array.from({length:51},(_,i)=>'请调整第'+(i+1)+'页的标题样式')]) {
    for (const at of [0,3,list.length]){
      const q=list.toSpliced(at,0,'网关端口和网关超时分别是多少？').join('，')
      const r=await run(q)
      assert.deepEqual(r.values,['4731','37 秒'])
      assert.ok(r.searches<=4,'extra searches '+r.searches)
    }
  }
  assert.equal(recallQueryPlan('保留左侧导航，补齐空状态，按钮统一对齐').some(p=>p.detail==='retention'),false)
  assert.ok(recallQueryPlan('快照保留多久？').some(p=>p.detail==='retention'))
  const queries=Array.from({length:67},(_,i)=>'设备'+i+'的端口是多少？')
  assert.ok(recallQueryPlan(queries.join('，')).filter(x=>x.role==='subquestion').length>=67)
})

test('code handoff summaries leave real questions, previous decisions and personal history on the full path', async () => {
  const { localCodeQuery, isRecallQuestion } = await import('../host/recall-intent.js')
  const localCodeTask = query => localCodeQuery(query) !== null
  for (const action of ['修复缓存模块', '先看 README，直接改 src/cache.js', '优化页面组件']) {
    for (const end of ['最后简要告诉我改了什么和测试结果。', '改完请列出改了哪些文件。', '告诉我这次改了什么。']) {
      const query = action + '，' + end
      assert.equal(isRecallQuestion(query), true)
      assert.equal(localCodeTask(query), true, query)
      for (const question of ['上次为什么取消缓存？', '网关端口是多少？', '上周的配置', '按我的偏好', '请回忆先前的决定。']) {
        for (const mixed of [question + query, query + question]) assert.equal(localCodeTask(mixed), false, mixed)
      }
    }
  }
  assert.ok(localCodeTask('只看代码，别改，告诉我什么地方有问题。'))
  assert.ok(localCodeTask('Fix the bug in src/cache.js. Summarize what changed and the test results.'))
  for (const query of ['代码改了什么？', '先看代码，哪次改坏了缓存？', '按照之前的决定修复接口。', '请总结这个月做了什么。',
    'What changed in the previous fix to src/cache.js?', '修复这个接口后，告诉我哪些配置来自生产环境。']) {
    assert.equal(localCodeTask(query), false, query)
  }
})

test('post-edit test summaries stay local without hiding independent questions about tests or memories', async () => {
  const {localCodeQuery} = await import('../host/recall-intent.js')
  for (const work of ['修复记忆插件的缓存模块', '优化长期记忆插件', '修改 src/net.ts']) {
    for (const report of ['最后简要告诉我改了什么、跑了哪些测试。','改完后说明改了哪些文件，做了哪些验证。','最后列出改了什么和测试结果。']) {
      assert.ok(localCodeQuery(work + '，' + report)?.includes(work))
      for (const extra of ['之前为什么这么写？','上次跑了哪些测试？','谁决定的？','哪项测试不稳定？','沿用我的习惯','记忆里说什么？']) {
        assert.equal(localCodeQuery(work + '，' + report + extra), null)
      }
    }
  }
  assert.ok(localCodeQuery('Fix src/api.ts. Report what you changed and which tests you ran.'))
  assert.equal(localCodeQuery('Fix src/api.ts. Which tests failed yesterday?'),null)
})

test('task attribute grounding survives subject expansion without crossing an explicit subject boundary', async () => {
  const {resolvePastWork} = await import('../host/work-recall.js')
  const projectKey = 'test-project', now = Date.now()
  for (const name of ['编译', '订单迁移', '缓存修复', '支付重构']) {
    for (const label of ['代号', '编号', '名称']) for (const field of ['工具', '策略', '模型', '方案', '分支', '环境', '模式']) {
      const ask = '上次这个项目的' + name + '任务' + label + '是什么？当时用的是什么' + field + '？'
      const plans = recallQueryPlan(ask).filter(p => p.role === 'subquestion').map(p =>
        ({...p, timeIntent:recallTimeIntent(p.query,now)}))
      const row = { id:'mem_identity',scope:'project',projectKey,kind:'fact',status:'active',
        content:'本次' + name + '任务' + label + '为 ID-77，' + field + '为青竹。' }
      const recall = rows => resolvePastWork(plans, { now, projectKey,
        allowed: r => r.projectKey === projectKey && r.status === 'active',
        lexicalSearch: (_,opts) => rows.filter(r => opts.acceptRanked(r)).map(record => ({record})),
      })
      assert.deepEqual(recall([row])?.map(h => h.record.id), [row.id,row.id], ask)
      for (const other of [[{...row,status:'candidate'}],[{...row,projectKey:'foreign'}],
        [row,{...row,id:'mem_ambiguous'}],[{...row,content:row.content.replace('，','，其他任务')}],
        [{...row,content:row.content.replace('青竹','未知')}]]){
        assert.equal(recall(other), null, ask)
      }
    }
  }
})
