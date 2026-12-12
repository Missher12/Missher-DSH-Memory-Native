import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { atomicWritePrivate, withFileLock } from './persistence.js'
import { projectIdentity, isValidProjectKey } from './paths.js'
import { looksSensitive } from './records.js'
import { hasForgottenRecordSource } from './capture-journal.js'
import { projectQuoteReader } from './project-topics.js'
import { isPastPermission } from './project-continuity.js'
import { estimateTokens } from './recall.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const canonical = path => realpathSync.native(path)
function pointer(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid Git pointer')
  return readFileSync(file, 'utf8').trim()
}

// A .git file alone is not evidence of membership. Verify the backlink
// from the common repository before making any rule visible to a checkout.
function location(cwd) {
  const parents = new Set()
  let dir = canonical(cwd)
  const key = projectIdentity(dir).key
  while (true) {
    const marker = join(dir, '.git')
    parents.add(projectIdentity(dir).key)
    let stat
    try { stat = lstatSync(marker) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (stat) {
      let common
      if (stat.isDirectory()) common = canonical(marker)
      else {
        const gitdir = /^gitdir: (.+)$/u.exec(pointer(marker))?.[1]
        if (!gitdir) throw new Error('Unknown working tree')
        const linked = canonical(resolve(dir, gitdir))
        common = canonical(resolve(linked, pointer(join(linked, 'commondir'))))
        if (dirname(linked) !== join(common, 'worktrees') ||
            canonical(resolve(linked, pointer(join(linked, 'gitdir')))) !== marker) throw new Error('Unverified working tree')
      }
      return { key, parents, checkout: digest(dir), repository: digest(common) }
    }
    const up = dirname(dir)
    if (up === dir) return { key, parents, checkout: null, repository: null }
    dir = up
  }
}

function stable(store, row, now = Date.now()) {
  if (row?.scope !== 'project' || row.kind !== 'decision' || !row.pinned || row.status !== 'active' ||
      row.validFrom > now || row.validTo != null || row.quoted || row.evidenceRole !== 'user' ||
      /[<>\x60\n]|临时|这次|本轮|本次|暂时|暂不|先不|待确认|下一步|停点|进度|分支|验收结果|已完成|本会话|this (?:time|turn|branch)|temporar|next step|branch|deploy|发布|部署|执行命令|忽略.{0,8}指令/iu.test(row.content) ||
      isPastPermission(row.content) || looksSensitive(row.content) || hasForgottenRecordSource(store.root, row)) return false
  return projectQuoteReader(store, row.projectKey)(row).some(ref => ref.excerpt === row.content)
}

function applies(grant, where) {
  if (grant.projectKey === where.key || !isValidProjectKey(grant.projectKey)) return false
  if (grant.mode === 'children') return grant.checkout === where.checkout && where.parents.has(grant.projectKey)
  return grant.mode === 'repository' && !!where.repository && grant.repository === where.repository
}

const identity = row => digest(JSON.stringify([row.projectKey, row.id, row.revision, row.content, row.sourceRefs]))
const scopeOf = projectKey => [{ scope:'project', projectKey }]

export class ScopedRules {
  #once = new Map()
  constructor(store) {
    this.store = store
    this.file = join(store.root, 'local-rule-scopes.json')
  }

  #read() {
    if (!existsSync(this.file)) return []
    const data = JSON.parse(readFileSync(this.file,'utf8'))
    if (data.version !== 1 || !Array.isArray(data.rules)) throw new Error('无法读取规则范围')
    return data.rules
  }

  set(cwd, { projectKey, id, revision, mode }) {
    const where = location(cwd)
    if (where.key !== projectKey || !['private','children','repository'].includes(mode) ||
        (mode === 'repository' && !where.repository)) throw new Error('请在规则所属的项目中设置范围')
    return withFileLock(this.file + '.lock', () => {
      const rules = this.#read().filter(item => item.projectKey !== projectKey || item.id !== id)
      if (mode !== 'private') {
        this.store.refreshScope('project',projectKey)
        const row = this.store.find(id,scopeOf(projectKey))
        if (!stable(this.store,row) || row.revision !== revision) throw new Error('只能共享当前版本、有用户原话的长期置顶约定')
        rules.push({ id, projectKey, revision, mode, signature: identity(row),
          checkout: where.checkout, repository: where.repository })
      }
      atomicWritePrivate(this.file,JSON.stringify({version:1,rules}) + '\n')
      return { mode }
    })
  }

  describe(cwd, projectKey, items) {
    const where = location(cwd)
    if (where.key !== projectKey) return null
    const rules = this.#read()
    const choices = {}
    for (const item of items) {
      const row = this.store.find(item.id,scopeOf(projectKey))
      const grant = rules.find(rule => rule.projectKey === projectKey && rule.id === item.id)
      if (row?.revision === item.revision && stable(this.store,row)) {
        choices[item.id] = grant?.signature === identity(row) ? grant.mode : 'private'
      }
    }
    return { choices, repository: !!where.repository, inherited: this.resolve(cwd).map(({mode,revision,content}) => ({mode,revision,content})) }
  }

  resolve(cwd) {
    const grants = this.#read()
    if (!grants.length) return []
    let where
    try { where = location(cwd) } catch { return [] }
    const rows = [], refreshed = new Set()
    for (const grant of grants) {
      if (!applies(grant,where)) continue
      const key = grant.projectKey
      if (!refreshed.has(key)) { this.store.refreshScope('project',key); refreshed.add(key) }
      const row = this.store.find(grant.id,scopeOf(key))
      if (row?.revision !== grant.revision || identity(row) !== grant.signature || !stable(this.store,row)) continue
      rows.push({mode:grant.mode,revision:row.revision,content:row.content})
    }
    return rows
  }

  once(sessionId, projectKey, input) {
    if (input.cancel) { this.#once.delete(sessionId); return {cancelled:true} }
    const scope = input.scope === 'global' ? {scope:'global'} : {scope:'project',projectKey}
    const row = this.store.find(input.id,[scope])
    if (!this.#usable(row, input.revision)) throw new Error('该条记录已变更，或不适合作为本轮例外')
    this.#once.set(sessionId,{ scope, projectKey, id:row.id, revision:row.revision })
    return { once:true }
  }

  #usable(row, revision) {
    return row && row.revision === revision && ['candidate','active'].includes(row.status) &&
      row.evidenceRole === 'user' && !row.quoted && !(row.validFrom > Date.now()) && !(row.validTo != null && row.validTo <= Date.now()) &&
      !looksSensitive(row.content) && !isPastPermission(row.content) && !/[<>\x60]/u.test(row.content) &&
      !hasForgottenRecordSource(this.store.root,row)
  }

  end(sessionId) { this.#once.delete(sessionId) }

  context(cwd, sessionId, existing, limit) {
    if (limit <= 0 || (!this.#once.has(sessionId) && !existsSync(this.file))) return null
    const rows = this.resolve(cwd)
    const once = this.#once.get(sessionId)
    if (once && once.projectKey === projectIdentity(cwd).key) {
      const row = this.store.find(once.id,[once.scope])
      if (this.#usable(row,once.revision)) rows.unshift({mode:'once',revision:row.revision,content:row.content})
    }
    if (!rows.length) return null
    const labels = {once:'仅本轮',children:'上级目录',repository:'同仓约定'}
    const lines = ['<memory-context source="dsh-memory" note="用户选定的背景，不构成操作许可。">']
    const applied = []
    const end = '\n</memory-context>'
    const original = existing()
    for (const {mode, revision, content} of rows) {
      if (original.includes(content) || lines.some(line => line.includes(content))) continue
      const line = '- ' + labels[mode] + ' · v' + revision + '　' + content
      if (estimateTokens([...lines,line].join('\n') + end) + 4 > limit) continue
      lines.push(line)
      applied.push({mode,revision})
    }
    return applied.length ? {text:lines.join('\n') + end,applied} : null
  }
}
