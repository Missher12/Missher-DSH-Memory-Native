import assert from 'node:assert/strict'
import test from 'node:test'
import { contradictsSetting, resolveNamedSetting, settingRequest } from '../host/setting-evidence.js'
import { MemoryIndex } from '../host/search.js'
import { slotEvidence } from '../host/recall-flow.js'
import { exactPropertyHit, recallAnchorTerms } from '../host/recall.js'

const key = 'project-test'
const fact = (content, i = 0) => ({ id: 'mem_row_' + i, content, scope: 'project', projectKey: key, kind: 'fact',
  revision: 1, status: 'active', updatedAt: 1, confidence: .95 })
function lookup(question, contents) {
  const index = new MemoryIndex().rebuild(contents.map(fact))
  return resolveNamedSetting(settingRequest(question), { now: 10, projectKey: key,
    lexicalSearch: (...args) => index.search(...args), allowed: () => true })
}

test('a second subject routes mixed schedules to clause checks and cannot lend a time', () => {
  for (const name of ['银帆', '松尾', '冷杉']) {
    for (const later of ['报表', '审计报表', '日报', '月报']) {
      const mixed = name + '快照正常启用，' + later + '每天 04:20 执行。'
      assert.equal(lookup(name + '快照几点执行', [mixed]), null)
      assert.equal(contradictsSetting(settingRequest(later + '几点开始'), fact(mixed)), false)
    }
  }
})

test('a compound snapshot name survives the possessive without dropping owner or type', () => {
  for (const owner of ['雾汀账本', '海岛系统', '渡鸦项目']) {
    const query = owner + '方案快照生成文件保留多久'
    const right = owner + '的方案快照生成文件保留 37 天。'
    const others = [owner + '的快照保留 55 天。', '新' + right, owner + '的审计日志保留 41 天。']
    assert.equal(contradictsSetting(settingRequest(query), fact(right)), false)
    assert.equal(lookup(query, others), null)
    assert.equal(lookup(query, [...others, right])?.hits[0].record.content, right)
  }
})

test('a port value and its qualifier must come from the same clause', () => {
  for (const [a, b] of [['对内', '对外'], ['测试环境', '生产环境'], ['HTTP', 'HTTPS'], ['TCP', 'UDP']]) {
    for (const [open, closed] of [[a, b], [b, a]]) {
      for (const pair of [[closed + '端口未开放', open + '端口为 5512'], [open + '端口为 5512', closed + '使用默认值']]) {
        const text = '晴山网关' + pair.join('，') + '。'
        const ask = name => '晴山网关' + name + '端口是多少'
        assert.equal(lookup(ask(closed), [text]), null, text)
        assert.equal(contradictsSetting(settingRequest(ask(closed)), fact(text)), true, text)
        assert.equal(lookup(ask(open), [text])?.entries[0].value, '5512', text)
      }
    }
  }
})

test('a negative or retired value cannot establish the current setting', () => {
  for (const name of ['雨林', '暮云', '浅湾']) {
    const question = name + '归档保留几天'
    for (const suffix of ['并不保留 37 天', '没有保留 37 天', '保留 37 天，已经废弃', '保留 37 天的规定已撤销']) {
      const content = name + '归档' + suffix + '。'
      assert.equal(contradictsSetting(settingRequest(question), fact(content)), true, content)
      assert.equal(lookup(question, [content]), null)
    }
    const correction = name + '归档不再保留 37 天，改为保留 63 天。'
    assert.equal(lookup(question, [correction])?.entries[0].value, '63 天')
    assert.equal(lookup(question, [correction.replace('改为', '建议改为')]), null)
  }
})

test('a port or clock must satisfy the qualifier in both directions', () => {
  for (const [terms, query, statement] of [
    [['测试环境', '生产环境', '开发环境', '预发布环境'], '云杉网关的_端口是多少', '云杉网关_端口为 9255。'],
    [['对外', '对内', '管理'], '玉树网关_端口是多少', '玉树网关_端口为 7428。'],
    [['HTTP', 'HTTPS'], '齐峰网关_端口是多少', '齐峰网关_端口为 5319。'],
    [['TCP', 'UDP'], '石林网关_端口是多少', '石林网关_端口为 4288。'],
    [['每天', '每周', '每月'], '南浦快照_几点执行', '南浦快照_ 11:42 执行。'],
    [['开始', '结束'], '苍泽归档几点_', '苍泽归档每天 14:33 _。'],
  ]) for (const a of terms) for (const b of terms) {
    const q = query.replace('_', a), content = statement.replace('_', b)
    assert.equal(contradictsSetting(settingRequest(q), fact(content)), a !== b, q + ' ' + content)
    assert.equal(Boolean(lookup(q, [content])), a === b, q + ' ' + content)
  }
})

test('known incompatible settings cannot reappear through a semantic or cold fallback', () => {
  for (const [q, examples] of [
    ['寒梅网关现在的监听端口是多少', ['之前端口为 6001', '旧端口是 6002', '端口还没敲定，先试 6003',
      '端口也许是 6004', '并未使用端口 6005', '不用端口 6006', '端口是 99612', '管理端口是 6012']],
    ['寒梅队列多久重试一次', ['每 12 秒检查一次健康状态', '每隔 40 秒上报心跳', '超时为 37 秒']],
    ['寒梅队列超时几秒', ['健康检查间隔为 63 秒', '退避为 72 秒', '两次重试相隔 16 秒']],
    ['寒梅队列多久上报一次心跳', ['重试间隔为 35 秒', '请求超时为 52 秒']],
  ]) for (const text of examples) {
    const content = q.slice(0, 4) + text + '。'
    assert.equal(contradictsSetting(settingRequest(q), fact(content)), true, content)
    assert.equal(lookup(q, [content]), null)
  }
})

test('a shorter name with the same suffix cannot replace a longer one, even around direction words', () => {
  for (const extra of ['东', '西', '上', '云', '北', '南', '下', '海']) {
    const names = ['芦溪', '芦溪' + extra]
    const content = names.map((name, i) => name + '网关的监听端口为 ' + (5100 + i) + '。')
    for (const [i, name] of names.entries()) {
      const q = name + '网关端口是多少'
      assert.equal(lookup(q, content)?.hits[0].record.content, content[i])
      assert.equal(lookup(q, [content[1 - i]]), null)
    }
  }
})

test('an exact name probe reads only the rare posting, including on a lazy Rust snapshot', () => {
  const rows = Array.from({ length: 600 }, (_, i) => fact((i % 2 ? '平溪' : '兰海') + i + '网关端口为 6110。', i))
  const answer = fact('兰溪网关端口为 5139。', rows.length)
  rows.push(answer)
  for (const accelerated of [false, true]) {
    const snapshot = new MemoryIndex({ accelerateRebuild: accelerated }).rebuild(rows).cacheSnapshot()
    const read = new Set()
    const index = new MemoryIndex().restore({ ...snapshot, slots: rows.map((_, i) => i),
      hotAt: i => rows[i], recordAt: i => { read.add(i); return rows[i] } })
    const resolve = name => resolveNamedSetting(settingRequest(name + '网关的端口是多少？'), {
      projectKey: key, now: 10, allowed: () => true, lexicalSearch: (...args) => index.search(...args),
    })
    assert.deepEqual(resolve('兰溪')?.hits.map(h => h.record.id), [answer.id])
    assert.equal(resolve('兰田'), null)
    assert.equal(read.size, 1, 'single-character neighbors must stay lazy')
    assert.equal(index.search('兰溪', { limit: rows.length, projectKey: key }).length, rows.length, 'normal search still expands terms')
  }
})

test('explicit numeric listeners answer port questions only for the right service and side', () => {
  for (const name of ['临夏', '齐云', '北滩']) {
    const query = name + '网关对外端口是多少'
    const plan = { role: 'root', query, timeIntent: { kind: 'current', at: 10 }, setting: settingRequest(query) }
    const supported = tail => slotEvidence(plan, [{ record: fact('记录如下：' + name + '网关' + tail + '。') }], true).length > 0
    for (const valid of ['公网监听 7771', '对外监听 TCP 8080', '外网监听：６５５３５', '公网端口为 8080/udp']) {
      assert.ok(supported(valid), valid)
    }
    for (const invalid of ['公网监听 0', '公网监听 65536', '对内监听 77', '公网未监听 7771', '公网监听 15 秒',
      '公网监听 10.0.0.1', '公网监听 12:30', '公网监听 2026 年', '公网监听 5 次', '公网监听 1.5',
      '公网监听 2026-12-25', '公网监听 10 /秒', '公网监听 120 ms', '公网监听 2026/12/25',
      '公网已启用。另一网关公网监听 7771', '公网已停用，调试代理公网监听 7771', '公网监听 7771 已撤销']) {
      assert.equal(supported(invalid), false, invalid)
    }
  }
})

test('time units in a gateway name do not turn an exact port into a duration', () => {
  for (const name of ['天野', '天鹿', '青天', '星辰', '春晓']) {
    const query = name + '网关对外端口'
    const plan = { role: 'root', query, timeIntent: { kind: 'current', at: 10 },
      setting: settingRequest(query), entityTerms: recallAnchorTerms(query) }
    for (const value of ['监听 7771', '端口使用的是 443']) {
      assert.ok(exactPropertyHit(plan, { record: fact(name + '网关公网' + value + '。') }), name)
      assert.ok(!exactPropertyHit(plan, { record: fact(name + '网关内网' + value + '。') }), name)
      assert.ok(!exactPropertyHit(plan, { record: fact('四季网关公网' + value + '。') }), name)
    }
  }
})

test('a separate withdrawal applies only to the immediately preceding service and property', () => {
  for (const name of ['天野', '紫杉', '北屿']) {
    const query = name + '网关对外端口是多少'
    const plan = { role: 'root', query, timeIntent: { kind: 'current', at: 10 }, setting: settingRequest(query) }
    for (const sep of ['。', '；', '\n', '，']) {
      const supported = tail => slotEvidence(plan, [
        { record: fact('部署笔记：' + name + '网关公网端口为 5527' + sep + tail + '。') },
      ], true).length > 0
      for (const tail of ['该端口已撤销', '此端口已关闭', '该设置已作废', '这条规定已废止', '已撤销']) {
        assert.equal(supported(tail), false, name + sep + tail)
      }
      for (const tail of ['调试代理已关闭', '研发日志已废弃', '内网端口已撤销', '南江网关内网监听 2222。该端口已撤销']) {
        assert.equal(supported(tail), true, name + sep + tail)
      }
    }
  }
})

test('a note or log label cannot steal its named service setting or lose its own retention', () => {
  for (const label of ['部署笔记', '管理员日志', '审计日志', '交接笔记']) {
    for (const separator of [': ', '：']) {
      const record = fact(label + separator + '秋岚网关公网端口已改为 8199。')
      assert.equal(contradictsSetting(settingRequest('秋岚网关对外端口是多少'), record), false)
      assert.equal(contradictsSetting(settingRequest('云海网关对外端口是多少'), record), true)
      // Generic headings such as 审计日志 deliberately have no named request.
      const query = label + '对外端口是多少'
      const plan = { role: 'root', query, timeIntent: { kind: 'current', at: 10 }, setting: settingRequest(query) }
      assert.equal(slotEvidence(plan, [{ record }], true).length, 0, label)
      assert.equal(contradictsSetting(settingRequest(label + '保留几天'), fact(label + separator + '保留 30 天。')), false)
    }
  }
})

test('free-text ports preserve explicit assignments and reject unrelated numbers', () => {
  for (const name of ['云潮', '寒舟', '林泉']) {
    const query = name + '网关对外端口是多少'
    const plan = { role: 'root', query, timeIntent: { kind: 'current', at: 10 }, setting: settingRequest(query) }
    const supported = tail => slotEvidence(plan, [
      { record: fact('记录如下：' + name + '网关公网端口' + tail + '。') },
    ], true).length > 0
    for (const verb of ['为', '是', '号：', '设为', '设置为', '改为', '改成', '配置为', '使用', '固定为', '', '在', '=',
      '定为', '默认是', '已改为', '现在是', '设置成', '使用的是', '已经确定为', '已定为', '是 TCP', '改到了', '开启在',
      '从 9010 改为', '已由 9911 调整为']) {
      for (const value of ['1', '7771', '７７７１', '65535']) {
        assert.ok(supported(verb + ' ' + value), verb + ' ' + value)
      }
    }
    for (const invalid of ['为 0', '号是 80000', '未定，最多重试 77 次', '待讨论，代理服务端口是 7771',
      '已开，代理服务端口号 7771', '尚未指定，内网端口是 7771', '为 7771 秒', '为 7771 天', '是 12.6',
      '开放在 2026 年', ' 7771 已撤销', '不是 7771', '比如 7771', '号还没定，日志上限 4000',
      '是 56 ms', '是 256 MB', '是 12:30', '是 10.0.0.1', '是 192.168.1.1:8080', '为 3 周',
      '是 2026-08-01', '是 60 /分钟', '是 7 小时', '从 8000 改为 99999']) {
      assert.equal(supported(invalid), false, invalid)
    }
  }
})

test('a free-text port must match the requested side, owner, protocol and environment', () => {
  for (const name of ['云潮', '初夏', '雾汀']) {
    const target = name + '网关'
    for (const [ask, right, wrong] of [['对外', '公网', '内部'], ['内网', '对内', '外网'],
      ['生产环境', '正式环境', '测试环境'], ['管理', '控制台', '公网'],
      ['https', 'HTTPS', 'HTTP'], ['udp', 'UDP', 'TCP']]) {
      const query = target + ask + '端口是多少'
      const plan = { role: 'root', query, timeIntent: { kind: 'current', at: 10 }, setting: settingRequest(query) }
      const supported = content => slotEvidence(plan, [{ record: fact(content) }], true).length > 0
      const prefix = '记录如下：' + target
      for (const tail of [wrong + '端口为 5472。', '端口为 5473。', right + '端口还没定。',
        right + '端口为 0。', right + '端口为 76543。', right + '端口尚未确定，巡检间隔为 50 秒。',
        '已上线。对照网关' + right + '端口为 5272。', right + '端口已确定，代理网关端口为 5172。']) {
        assert.equal(supported(prefix + tail), false, query + ' ← ' + tail)
      }
      for (const value of [1, 5537, 65535]) {
        assert.ok(supported(prefix + right + '端口为 ' + value + '。'), query + ' ' + value)
      }
    }
  }
})
