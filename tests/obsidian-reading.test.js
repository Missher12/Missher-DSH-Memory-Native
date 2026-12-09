import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, renameSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep, win32 } from 'node:path'
import { MemoryStore } from '../host/store.js'
import { MemoryIndex } from '../host/search.js'
import { ObsidianSync } from '../host/obsidian-sync.js'
import { resolveObsidianTarget } from '../host/obsidian.js'
import { promoteMemoryToKnowledge } from '../host/knowledge.js'
import { buildReadingPages, refreshReadingPages } from '../host/obsidian-reading.js'
import { managedHistoryName } from '../host/obsidian-artifacts.js'
import { noteDigest } from '../host/obsidian-note.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-reading-')), vault = join(root, 'vault')
  mkdirSync(vault)
  const store = new MemoryStore({ root: join(root, 'data') }).open(), index = new MemoryIndex()
  const config = { vaultPath: vault, folder: 'DSH Memory', autoSync: true }
  const controllers = new Set()
  const make = () => {
    const controller = new ObsidianSync({ root: store.root, store, index, getConfig: () => config })
    controllers.add(controller)
    return controller
  }
  const sync = make(), dir = join(vault, config.folder)
  const write = input => {
    const result = store.write({ kind: 'fact', scope: 'project', projectKey: 'project-alpha', confidence: .95, topic: '备份', ...input })
    assert.equal(result.ok, true, result.reason); return result.record
  }
  t.after(() => { for (const controller of controllers) controller.dispose(); rmSync(root, { recursive: true, force: true }) })
  return { root, store, index, config, make, sync, dir, write }
}
const topicPages = dir => readdirSync(join(dir, '阅读/主题')).map(file => ({ file: join(dir, '阅读/主题', file), text: readFileSync(join(dir, '阅读/主题', file), 'utf8') }))
const pageKeyFromFile = (base, file, pathApi = { relative, sep }) => pathApi.relative(base, file).split(pathApi.sep).join('/')

test('the reading home stays short, and decisions are grouped within their project', t => {
  const c = setup(t)
  const scope = 'project-alpha'
  const release = c.write({ projectKey: scope, kind: 'decision', topic: '发布节奏', content: '试用通过之后再发正式版。' })
  c.write({ projectKey: scope, kind: 'decision', topic: 'Docker 部署', content: '先在本地验证服务迁移。' })
  c.write({ projectKey: scope, kind: 'decision', topic: '设置页交互', content: '把常用操作放到第一屏。' })
  c.write({ projectKey: scope, kind: 'decision', topic: '数据脱敏', content: '用样例替换涉及个人的内容。' })
  for (let n = 0; n < 20; n++) c.write({ projectKey: `proj-${n}`, content: `独立项目 ${n} 的资料。`, topic: `项目背景 ${n}` })
  const anonymous = '2fe04be1-8166-4d0a-85f6-bd8429e426af-ab914cfe17d2'
  c.write({ projectKey: anonymous, content: '未命名工作区资料。' })
  const { pages } = buildReadingPages({ records: c.store.listAll(), notes: [], files: new Map(), folder: 'DSH Memory' })
  const home = pages.get('阅读/首页.md')
  assert.ok((home.match(/\[\[/g) ?? []).length <= 10)
  assert.doesNotMatch(home, /2fe04be1/u)
  assert.match(home, /全部项目/u)
  const all = pages.get('阅读/全部项目.md')
  assert.match(all, /未命名工作区/u)
  assert.match(all, /\|proj-19\]\]/u)
  const [decision] = [...pages.values()].filter(body => body.startsWith('# project-alpha · 决策'))
  for (const type of ['版本与发布', '部署与运维', '数据与安全', '产品与体验']) assert.match(decision, new RegExp(`## ${type}`, 'u'))
  assert.ok(decision.includes(release.content))
  assert.match(decision, /\|原记录\]\]/u)
})

test('Windows local topic paths map to stable POSIX reading keys', () => {
  const base = win32.resolve('C:\\vault\\DSH Memory')
  const file = win32.join(base, '阅读', '主题', 'CloudSync-deadbeef.md')
  assert.equal(pageKeyFromFile(base, file, win32), '阅读/主题/CloudSync-deadbeef.md')
})

test('reading groups complete source text and decisions by topic, keeps project boundaries and valid wiki targets', async t => {
  const c = setup(t)
  c.write({ content: '快照时间 06:17，保留 37 天。' })
  c.write({ kind: 'decision', content: '决定改为 06:17，因为凌晨导入任务到 06:00 才结束。' })
  c.write({ projectKey: 'project-beta', content: '另一个项目保留 7 天。' })
  const note = c.write({ content: '完整备份方案' }); promoteMemoryToKnowledge(c.store.root, note)
  const result = await c.sync.run(); assert.deepEqual(result.errors, [])
  const pages = topicPages(c.dir), alpha = pages.find(p => p.text.includes('快照时间'))
  assert.match(alpha.text, /37 天/u); assert.match(alpha.text, /因为凌晨导入任务到 06:00/u)
  assert.doesNotMatch(alpha.text, /另一个项目保留/u); assert.match(alpha.text, /## 完整笔记/u)
  const decisionFile = readdirSync(join(c.dir, '阅读/决策'))[0]
  assert.match(readFileSync(join(c.dir, '阅读/决策', decisionFile), 'utf8'), /因为凌晨导入任务到 06:00/u)
  assert.match(readFileSync(join(c.dir, '阅读/首页.md'), 'utf8'), /\|按类型查看\]\]/u)
  for (const file of ['阅读/首页.md', ...pages.map(p => pageKeyFromFile(c.dir, p.file))]) {
    for (const [, target] of readFileSync(join(c.dir, file), 'utf8').matchAll(/\[\[([^|\]]+)\|/gu)) assert.ok(statSync(join(c.config.vaultPath, target + '.md')).isFile(), target)
  }
})

test('incremental rendering keeps unchanged topics and collections without formatting their bodies', t => {
  const c = setup(t)
  const changed = c.write({ topic: '快照', content: '更新前的完整约定', kind: 'decision' })
  const next = { ...changed, revision: changed.revision + 1, content: '更新后的完整约定' }
  const moved = c.write({ topic: '旧主题', content: '归类到新主题的资料' })
  const note = { scope: 'project', projectKey: 'project-alpha', memoryId: moved.id, topic: '旧主题', title: '相关笔记', file: 'linked.md' }
  const other = c.write({ projectKey: 'project-beta', content: '另一项目完整记录' })
  const now = Date.now(), folder = c.config.folder
  const first = buildReadingPages({ records: [changed, moved, other], notes: [note], files: new Map(), folder, now })
  const input = {
    records: [next, { ...moved, status: 'deleted' }, other], notes: [note],
    files: new Map([[next.id, '另一个文件名.md']]), folder, now,
  }
  const full = buildReadingPages(input)
  const incremental = buildReadingPages({ ...input, previousInputs: first.inputs })
  const unchanged = [...first.pages].filter(([, text]) => text.includes('另一项目完整记录')).map(([file]) => file)
  assert.ok(unchanged.length >= 2)
  for (const file of unchanged) {
    assert.equal(incremental.pages.has(file), false)
    assert.equal(incremental.inputs[file], first.inputs[file])
  }
  const merged = new Map([...first.pages].filter(([file]) => Object.hasOwn(incremental.inputs, file)))
  for (const [file, body] of incremental.pages) merged.set(file, body)
  assert.deepEqual(merged, full.pages)
  assert.ok([...incremental.pages.values()].some(text => text.includes('另一个文件名')))
  assert.ok(![...merged.values()].some(text => text.includes('linked.md')))
})

test('an unchanged incremental reopen does not enumerate the memory library', async t => {
  const c = setup(t)
  c.write({ content: '打开后没有新改动的原话' })
  assert.deepEqual((await c.sync.run()).errors, [])
  c.sync.dispose()
  const resumed = c.make(), listAll = c.store.listAll.bind(c.store)
  let listCalls = 0
  c.store.listAll = (...args) => { listCalls++; return listAll(...args) }
  const result = await resumed.run({ fullScan: false })
  assert.equal(result.mode, 'incremental')
  assert.equal(listCalls, 0)
})

test('reading merges only formatting variants and explicit same-topic aliases, with redirects that preserve personal additions', async t => {
  const c = setup(t)
  const alias = c.write({ topic: 'CloudSync', content: 'CloudSync保留 30 天。' })
  const canonical = c.write({ topic: '云同步', content: '云同步也称 CloudSync，由项目负责维护。' })
  c.write({ topic: '备份 计划', content: '空格写法的备份计划。' })
  c.write({ topic: '备份计划', content: '紧凑写法的备份计划。' })
  c.write({ topic: '备份计划历史', content: '相似名称但不同主题。' })
  c.write({ projectKey: 'project-beta', topic: '云同步', content: '另一项目的独立云同步。' })
  await c.sync.run()

  const pages = topicPages(c.dir)
  const merged = pages.find(page => page.text.includes(alias.content) && page.text.includes(canonical.content))
  assert.ok(merged, 'explicit alias should share the canonical topic page')
  assert.match(merged.text, /## 主题归并/u)
  assert.match(merged.text, /CloudSync/u)
  assert.match(merged.text, /也称/u)
  assert.ok(pages.some(page => page.text.includes('相似名称但不同主题。')))
  assert.ok(pages.some(page => page.text.includes('另一项目的独立云同步。')))
  assert.equal(pages.filter(page => page.text.includes('空格写法的备份计划。') || page.text.includes('紧凑写法的备份计划。')).length, 1)

  const redirect = pages.find(page => pageKeyFromFile(c.dir, page.file).startsWith('阅读/主题/CloudSync-'))
  assert.ok(redirect, 'old topic path should remain as a redirect')
  assert.match(redirect.text, /已归并/u)
  assert.match(redirect.text, /\[\[[^|]+\|云同步\]\]/u)
  const built = buildReadingPages({ records: c.store.listAll({ includeDeleted: true }), notes: [], files: new Map(), folder: c.config.folder })
  assert.ok(built.sources.get(pageKeyFromFile(c.dir, redirect.file)).includes(canonical), 'redirect depends on the record that proves the alias')
  for (const [, target] of redirect.text.matchAll(/\[\[([^|\]]+)\|/gu)) {
    assert.ok(statSync(join(c.config.vaultPath, target + '.md')).isFile(), target)
  }
  writeFileSync(redirect.file, redirect.text + '\n我在旧主题页补充的内容仍要保留。\n')
  c.store.update(alias.id, { content: 'CloudSync更新为 45 天。' }, [{ scope: 'project', projectKey: 'project-alpha' }])
  assert.deepEqual((await c.sync.run()).errors, [])
  const refreshedRedirect = readFileSync(redirect.file, 'utf8')
  assert.match(refreshedRedirect, /已归并/u)
  assert.match(refreshedRedirect, /我在旧主题页补充的内容仍要保留/u)
  const refreshedCanonical = topicPages(c.dir).find(page => page.text.includes('更新为 45 天。'))
  assert.ok(refreshedCanonical)
  assert.doesNotMatch(refreshedCanonical.text, /保留 30 天/u)
})

test('a note linked to an inactive memory cannot prove that two current topics are aliases', t => {
  const c = setup(t), original = c.write({ topic: '星港备份', content: '备份原话。' })
  const other = { ...original, id: 'mem-other', topic: '星港快照', content: '快照原话。' }
  const proof = { ...original, id: 'mem-proof', status: 'candidate', content: '待确认的别名来源。' }
  const note = { scope: 'project', projectKey: 'project-alpha', topic: '星港备份', title: '别名线索', file: 'alias.md', memoryId: proof.id, content: '星港备份也称星港快照。' }
  const { pages } = buildReadingPages({ records: [original, other, proof], notes: [note], files: new Map(), folder: 'DSH Memory' })
  const topicBodies = [...pages].filter(([file]) => file.startsWith('阅读/主题/')).map(([, body]) => body)
  assert.equal(topicBodies.some(body => body.includes(original.content) && body.includes(other.content)), false)
})

test('a redirect rechecks an alias proof stored under another topic before writing', async t => {
  const c = setup(t); c.write({ topic: 'CloudSync', content: '独立的旧主题来源。' })
  const proof = c.write({ topic: '云同步', content: '云同步也称 CloudSync。' })
  assert.deepEqual((await c.sync.run()).errors, [])
  const redirect = topicPages(c.dir).find(page => pageKeyFromFile(c.dir, page.file).startsWith('阅读/主题/CloudSync-'))
  assert.ok(redirect)

  const replace = c.sync.replace.bind(c.sync)
  let removedProof = false, wroteRedirect = false
  c.sync.replace = async (file, ...args) => {
    const result = await replace(file, ...args)
    if (!removedProof && pageKeyFromFile(c.dir, file).startsWith('阅读/主题/云同步-')) {
      c.store.remove(proof.id, [{ scope: 'project', projectKey: 'project-alpha' }])
      removedProof = true
    }
    if (file === redirect.file) wroteRedirect = true
    return result
  }
  const result = { errors: [] }
  await refreshReadingPages(c.sync, c.dir, c.config, result)
  assert.equal(removedProof, true)
  assert.equal(wroteRedirect, false)
  assert.ok(result.errors.some(error => error.file === pageKeyFromFile(c.dir, redirect.file)))
})

test('unclassified entries stay unclassified instead of being inferred into a named theme', t => {
  const c = setup(t), named = c.write({ content: '已有主题的原话。' }), uncategorized = { ...named, id: 'uncategorized', topic: '', content: '未分类内容。' }
  const { pages } = buildReadingPages({ records: [named, uncategorized], notes: [], files: new Map(), folder: 'DSH Memory' })
  const texts = [...pages.values()].join('\n')
  assert.match(texts, /# 未分类/u)
  assert.match(texts, /未分类内容。/u)
  assert.match(texts, /# 备份/u)
  assert.doesNotMatch(texts, /主题归并[\s\S]*?未分类内容/u)
})

test('renamed source files still resolve and unchanged sync does not rewrite reading pages or memory revisions', async t => {
  const c = setup(t), record = c.write({ content: '稳定的原始内容' })
  await c.sync.run()
  renameSync(join(c.dir, record.id + '.md'), join(c.dir, '自然标题.md'))
  await c.sync.run()
  const page = topicPages(c.dir)[0]
  assert.match(page.text, /自然标题\|原记录/u)
  const time = statSync(page.file).mtimeMs, revision = c.store.find(record.id, [{scope:'project', projectKey:'project-alpha'}]).revision
  const result = await c.sync.run()
  assert.equal(statSync(page.file).mtimeMs, time); assert.equal(result.imported, 0)
  assert.equal(c.store.find(record.id, [{scope:'project', projectKey:'project-alpha'}]).revision, revision)
})

test('personal additions survive refresh and restart; edits inside generated text get a visible preserved copy', async t => {
  const c = setup(t), record = c.write({ content: '原始的备份约定' })
  await c.sync.run()
  c.sync.dispose()
  const page = topicPages(c.dir)[0]
  writeFileSync(page.file, page.text.replace('原始的备份约定', '我的区内修改') + '\n我自己的补充不能丢。\n')
  c.store.update(record.id, {content:'更新后的备份约定'}, [{scope:'project',projectKey:'project-alpha'}])
  assert.deepEqual((await c.make().run()).errors, [])
  const next = readFileSync(page.file, 'utf8')
  assert.match(next, /更新后的备份约定/u); assert.match(next, /我自己的补充不能丢/u); assert.match(next, /查看手动版本/u)
  const copies = readdirSync(join(c.dir, '阅读/手动修改'))
  assert.equal(copies.length, 1); assert.match(readFileSync(join(c.dir, '阅读/手动修改', copies[0]), 'utf8'), /我的区内修改/u)
})

test('forget removes derived content and linked notes from reading pages without re-importing it', async t => {
  const c = setup(t), record = c.write({ content: '需要遗忘的独有文字' })
  promoteMemoryToKnowledge(c.store.root, record)
  await c.sync.run()
  c.store.remove(record.id, [{scope:'project',projectKey:'project-alpha'}])
  assert.deepEqual((await c.sync.run()).errors, [])
  for (const page of topicPages(c.dir)) assert.doesNotMatch(page.text, /需要遗忘的独有文字|完整笔记|原记录/u)
  for (const file of readdirSync(join(c.dir, '阅读/知识库'))) assert.doesNotMatch(readFileSync(join(c.dir, '阅读/知识库', file), 'utf8'), /需要遗忘的独有文字/u)
  assert.doesNotMatch(readFileSync(join(c.dir, '阅读/首页.md'), 'utf8'), /备份/u)
  await c.sync.run()
  assert.equal(c.store.find(record.id, [{scope:'project',projectKey:'project-alpha'}]).status, 'deleted')
})

test('regenerating untouched reading pages does not retain their previous bodies', async t => {
  const c = setup(t)
  c.config.autoSync = false
  const old = '只在此记忆使用的旧阅读页标识 READING-5681。'
  const record = c.write({ content: old })
  await c.sync.run()
  assert.ok(topicPages(c.dir).some(page => page.text.includes(old)))
  const scope = [{ scope: 'project', projectKey: 'project-alpha' }]
  c.store.remove(record.id, scope)
  assert.equal(c.store.purge(record.id, scope), true)
  assert.deepEqual((await c.make().run()).errors, [])
  const history = join(c.dir, '_history')
  const archives = existsSync(history) ? readdirSync(history).map(file => readFileSync(join(history, file), 'utf8')) : []
  assert.ok(archives.every(text => !text.includes(old)))
  assert.ok(topicPages(c.dir).every(page => !page.text.includes(old)))
})

test('reopening repairs an interrupted reading page publication and retains edited temporary bytes', async t => {
  const c = setup(t)
  c.config.autoSync = false
  c.write({ content:'重开的阅读页仍有有效原文。' })
  await c.sync.run()
  const page = topicPages(c.dir)[0]
  const history = join(c.dir,'_history')
  mkdirSync(history,{ recursive:true })
  const pending = join(history,managedHistoryName('reading',noteDigest(page.text)))
  const edited = join(history,managedHistoryName('reading',noteDigest(page.text)))
  const author = page.text + '\n独立保留的手写内容。\n'
  renameSync(page.file,pending)
  writeFileSync(edited,author)
  c.sync.dispose()
  assert.deepEqual((await c.make().run()).errors,[])
  assert.equal(readFileSync(page.file,'utf8'),page.text)
  assert.equal(existsSync(pending),false)
  assert.equal(readFileSync(edited,'utf8'),author)
})

test('pre-existing personal home page is not overwritten or treated as a memory', async t => {
  const c = setup(t); c.write({content:'独立的界面测试'})
  mkdirSync(join(c.dir, '阅读'), {recursive:true})
  const home = join(c.dir, '阅读/首页.md'); writeFileSync(home, '# 这是我自己的首页\n')
  const result = await c.sync.run()
  assert.equal(readFileSync(home, 'utf8'), '# 这是我自己的首页\n')
  assert.ok(result.errors.some(e => e.file === '阅读/首页.md'))
  assert.equal(c.store.listAll().length, 1)
})

test('changing the vault builds its own reading layer even if the records did not change', async t => {
  const c = setup(t); c.write({content:'独立的同步目标'})
  await c.sync.run(); c.config.folder = 'Another folder'
  assert.deepEqual((await c.sync.run()).errors, [])
  assert.match(readFileSync(join(c.config.vaultPath, c.config.folder, '阅读/首页.md'), 'utf8'), /Another folder\/阅读\/项目/u)
})

test('future and expired facts and quoted material cannot appear as current agreements', t => {
  const c = setup(t), now = Date.now()
  const future = c.write({content:'未来才生效的约定', validFrom:now + 60000})
  const expired = c.write({content:'已经过期的旧约定', validTo:now - 1000})
  const quoted = c.write({content:'仅为引用的资料内容', quoted:true})
  const inputs = { records: [future, expired, quoted], notes: [], files: new Map(), folder: 'DSH Memory' }
  const first = buildReadingPages({ ...inputs, now })
  const topic = [...first.pages.keys()].find(file => file.startsWith('阅读/主题/'))
  assert.ok(topic)
  assert.doesNotMatch(first.pages.get(topic), /## 当前事实与偏好/u)
  assert.match(first.pages.get(topic), /## 尚未生效/u)
  assert.match(first.pages.get(topic), /## 历史记录/u)
  assert.match(first.pages.get(topic), /## 引用资料/u)
  const after = buildReadingPages({ ...inputs, now: now + 60001, previousInputs: first.inputs })
  assert.match(after.pages.get(topic), /## 当前事实与偏好/u)
})

test('a restart between writing generated pages and saving their baseline is recoverable', async t => {
  const c = setup(t); c.write({content:'首次写入被中断的记录'})
  await c.sync.run()
  const stateFile = join(c.store.root, readdirSync(c.store.root).find(file => file.startsWith('obsidian-state-')))
  const state = JSON.parse(readFileSync(stateFile, 'utf8')); delete state.readingPages
  writeFileSync(stateFile, JSON.stringify(state))
  assert.deepEqual((await c.make().run()).errors, [])
})

test('a symlink cannot redirect the derived reading directory outside the sync folder', async t => {
  const c = setup(t); c.write({content:'不允许越界写入的记录'})
  const elsewhere = join(c.root, 'personal'); mkdirSync(elsewhere); mkdirSync(c.dir, {recursive:true})
  symlinkSync(elsewhere, join(c.dir, '阅读'))
  await assert.rejects(c.sync.run(), /符号链接/u)
  assert.deepEqual(readdirSync(elsewhere), [])
})

test('Obsidian targets reject existing ancestor links that escape the vault and allow nested folders', t => {
  const c = setup(t)
  const elsewhere = join(c.root, 'outside')
  const vault = join(c.root, 'vault')
  mkdirSync(elsewhere)
  mkdirSync(join(vault, 'nested'))
  symlinkSync(elsewhere, join(vault, 'nested', 'redirect'))
  assert.throws(() => resolveObsidianTarget(vault, 'nested/redirect/new-folder'), /stay inside the vault/u)
  writeFileSync(join(vault, 'existing.md'), 'file')
  assert.throws(() => resolveObsidianTarget(vault, 'existing.md/Memory'), /not a directory/u)
  assert.equal(resolveObsidianTarget(vault, 'nested/notes/deeper').dir, join(vault, 'nested/notes/deeper'))
  const alias = join(c.root, 'vault-alias')
  symlinkSync(vault, alias)
  assert.equal(resolveObsidianTarget(alias, 'nested/notes').dir, join(alias, 'nested/notes'))
})
