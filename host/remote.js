import { reviewDecisions } from './memory-insights.js'
/**
 * Settings → Memory panel RPC.
 *
 * Two Host bindings are implemented, in preference order:
 *
 * 1. **Typert Remote (source mode).** A plain-JS `TypertRemoteService`
 *    subclass gets the `typertRemote` binding from its constructor, and every
 *    endpoint is marked by calling the exported `Remote(name)` decorator
 *    factory directly. The gateway's source-reflection mode derives the wire
 *    descriptor from the method name and its single `input` parameter, so no
 *    Typert code generator and no strict schema artifact are required. The
 *    client half mounts generated descriptors with the matching
 *    `input` wire field.
 *
 * 2. **Web-server handler fallback.** Only used when the protocol package
 *    cannot be resolved or the Remote binding is refused. It registers one
 *    exact POST route under a per-boot random path and injects that path into
 *    the page through the structured `webserver/index-inject` table. The
 *    client prefers the injected path and never mounts descriptors in that
 *    mode, so the two transports cannot both answer.
 *
 * Mutations reuse the capture pipeline's ordering: append the JSONL revision
 * through `MemoryStore`, then apply the same change to the in-memory
 * `MemoryIndex`; deletion writes a tombstone and drops the index document.
 *
 * @module dsh-memory/host/remote
 */

import { randomUUID } from 'node:crypto'
import { projectQuoteReader } from './project-topics.js'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import * as contract from './remote-contract.js'
import { PANEL_METHODS, PANEL_PACKAGE, PANEL_SERVICE, PanelInputError } from './remote-contract.js'

/** Injection global the web-server fallback writes for the Client half. */
export const PANEL_BOOT_GLOBAL = '__DSH_MEMORY__'
/** Maximum accepted JSON request body of the fallback route. */
const MAX_BODY_BYTES = 256 * 1024
/** Typert protocol package; imported lazily so a Host-only load never needs it. */
const TYPERT_PROTOCOL = '@deepseek-ai/dsh-typert-protocol'

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function sizeOf(value) {
  if (Array.isArray(value)) return value.length
  if (value !== null && typeof value === 'object') return Object.keys(value).length
  return undefined
}

/**
 * Diagnostic call log for the panel RPC. It answers one question that no Host
 * inspection can: did the live browser half actually reach the Host? A missing
 * file means the Settings section was never opened (or never called), a line
 * with `ok:false` is a real transport failure.
 */
function makePanelCallLogger(root) {
  if (typeof root !== 'string' || root === '') return () => {}
  return (entry) => {
    try {
      appendFileSync(join(root, 'panel-calls.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    } catch {
      // The log is advisory; never fail the panel call over it.
    }
  }
}

/**
 * Bind the pure contract operations to the live store/index/config.
 * @param {{ store: object, index: object, config: object, root?: string }} options
 */
export function createPanelBackend(options) {
  if (options.unavailable) {
    return Object.fromEntries(PANEL_METHODS.map(method => [method, method === 'stats'
      ? () => ({ health: options.getHealth(), unavailable: options.unavailable })
      : () => { throw new PanelInputError(options.unavailable.message) }]))
  }
  const backend = {
    isolation: options.isolation,
    store: options.store,
    index: options.index,
    root: options.root ?? null,
    syncService: options.obsidianSync ?? null,
    projectTopics: options.projectTopics, continuity: options.continuity,
    getIdleStatus: options.getIdleStatus,
    getContextUsage: options.getContextUsage,
    get config() {
      return typeof options.getConfig === 'function' ? options.getConfig() : (options.config ?? {})
    },
  }
  for (const key of [
    'synchronize', 'getProfile', 'getGraphRecords', 'getLastInjection', 'getLastExtraction',
    'getLastRecall', 'getLastRecallAsync', 'getSessionProjectKey', 'getSemanticStatus',
    'prepareSemantic', 'getSettingsIssue', 'getCaptureStatus', 'getHealthChecks',
    'onPanelRequest', 'retryCapture', 'runLocalSharing', 'refreshKnowledge', 'applySettings',
  ]) {
    backend[key] = typeof options[key] === 'function' ? options[key] : null
  }
  backend.list = (input) => {
    const page = contract.listMemories(backend,input)
    if (input?.withUsage && options.recallReportStore) {
      const counters = options.recallReportStore.usageFor(page.items)
      page.items.forEach((item,i)=>Object.assign(item,counters[i] ?? {recallCount:null,lastRecalledAt:null}))
    }
    return page
  }
  backend.reviewDecision = reviewDecisions(options)
  backend.projectRules = async (input = {}) => {
    const { sessionId, projectKey, action } = input
    const cwd = await options.getSessionDirectory?.(sessionId)
    if (!cwd || !options.rules || projectKey !== await backend.getSessionProjectKey?.(sessionId)) {
      throw new PanelInputError('请切换到该项目的会话后操作')
    }
    if (action === 'once') return options.rules.once(sessionId, projectKey, input)
    if (action === 'set') return options.rules.set(cwd, input)
    throw new PanelInputError('未知的规则操作')
  }
  backend.sessionMemory = async (input={}) => {
    const {sessionId,...patch}=input
    if (!options.sessionPolicy || typeof sessionId!=='string' || !sessionId || sessionId.length>180 ||
        !await backend.getSessionProjectKey?.(sessionId)) throw new PanelInputError('当前会话不可用')
    if (!Object.keys(patch).length) return options.sessionPolicy.get(sessionId)
    const policy=options.sessionPolicy.set(sessionId,patch)
    options.onSessionPolicy?.(sessionId,policy)
    return policy
  }
  backend.memoryReview = async (input={}) => {
    if (!options.reviews) throw new PanelInputError('记忆整理服务不可用')
    const {review,...summary}=await options.reviews.read()
    const {reason='candidate',offset=0}=input
    if (!['candidate','expired','conflict','duplicate'].includes(reason) ||
        !Number.isSafeInteger(offset) || offset<0) throw new PanelInputError('无效的整理范围')
    const matches=review.filter(item=>item.reasons.includes(reason) && (!input.kind || input.kind===item.kind) &&
      (!input.origin || input.origin===item.origin))
    if (reason==='conflict') matches.sort((a,b)=>a.conflictGroup-b.conflictGroup)
    const items=[], quotes=new Map()
    // Adopting a conclusion needs every revision in its group. Never send
    // a partial group, including when a refresh moves the page boundary.
    let start = offset, end = Math.min(offset + 12, matches.length)
    let previousOffset=Math.max(0,offset-12)
    if (reason === 'conflict' && start < matches.length) {
      start=0
      do {
        end=Math.min(start+12,matches.length)
        while (end < matches.length && matches[end-1].conflictGroup === matches[end].conflictGroup) end++
        if (offset < end) break
        previousOffset=start
        start=end
      } while (start < matches.length)
    }
    for (const row of matches.slice(start,end)) {
      const record=backend.store.find(row.id,[{scope:row.scope,projectKey:row.projectKey}])
      if (!record || record.revision!==row.revision || record.status==='deleted') continue
      if (row.scope==='project' && !quotes.has(row.projectKey)) {
        quotes.set(row.projectKey,projectQuoteReader(backend.store,row.projectKey))
      }
      const original=quotes.get(row.projectKey)?.(record)[0]
      items.push({...contract.projectRecord(record),reasons:row.reasons,conflictGroup:row.conflictGroup,
        original:original ? { excerpt:original.excerpt, sessionId:original.sessionId } : null,
        origin:record.quoted?'quoted':['user','assistant'].includes(record.evidenceRole)?record.evidenceRole:'unknown'})
    }
    if (reason === 'conflict' && items.length !== Math.max(0,end-start)) throw new PanelInputError('分组已变化，请刷新后重试。')
    return {...summary,items,total:matches.length,offset:start,previousOffset,pageSize:end-start}
  }
  backend.stats = (input) => {
    const sessionId = typeof input?.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : undefined
    const withProject = trustedProjectKey => {
      const stats = contract.computeStats(backend, input, trustedProjectKey)
      if (sessionId && trustedProjectKey && options.sessionPolicy &&
          (!input.projectKey || input.projectKey===trustedProjectKey)) {
        const policy=options.sessionPolicy.get(sessionId)
        if (input.sessionOnly===true) stats.sessionPolicy=policy
        if (!policy.read) return {...stats,lastRecall:null,contextUsage:null}
      }
      if (!backend.getLastRecallAsync) return stats
      return Promise.resolve(backend.getLastRecallAsync(input, trustedProjectKey))
        .then(lastRecall => ({ ...stats, lastRecall: lastRecall ?? null,
          contextUsage: stats.contextUsage ?? lastRecall?.contextUsage ?? null }))
    }
    if (sessionId === undefined || backend.getSessionProjectKey === null) return withProject(undefined)
    return Promise.resolve().then(() => backend.getSessionProjectKey(sessionId)).catch(() => null).then(withProject)
  }
  // Use the contract name by default. Only wire names that differ need an alias.
  const aliases = {
    activity: 'computeActivity', profile: 'computeProfile', rebuildIndex: 'rebuildMemoryIndex',
    backup: 'createBackup', history: 'memoryHistory', obsidianSync: 'syncObsidian',
    obsidianResolve: 'resolveObsidianConflict', update: 'applyUpdate', removeMemory: 'applyRemove',
  }
  const edits = new Set(['update', 'removeMemory', 'restoreMemory', 'purgeMemory', 'restoreRevision'])
  if (options.rules) backend.projectBrief = async input => {
    const page = contract.projectBrief(backend, input)
    if (input.sessionId && input.directory && !input.relatedTo) {
      try {
        const cwd = await options.getSessionDirectory(input.sessionId)
        if (cwd) page.rules = options.rules.describe(cwd, input.projectKey, page.sections.find(s => s.id === 'rules')?.items ?? [])
      } catch { page.rulesUnavailable = true }
    }
    return page
  }
  backend.localSharing = (input = {}) => {
    if (!backend.runLocalSharing) throw new PanelInputError('本机共享服务未配置')
    const action = input?.action ?? 'start'
    if (!['start', 'stop', 'status'].includes(action)) throw new PanelInputError('action must be start, stop, or status')
    return backend.runLocalSharing(action)
  }
  const logCall = makePanelCallLogger(backend.root)
  for (const method of PANEL_METHODS) {
    const handler = contract[aliases[method] ?? method]
    const operation = backend[method] ?? (handler && (input => handler(backend, input)))
    if (typeof operation !== 'function') throw new Error('Missing panel operation: ' + method)
    backend[method] = (input) => {
      const at = Date.now()
      backend.onPanelRequest?.(method)
      const sessionPoll = method === 'stats' && input?.sessionOnly === true
      const success = (resolved) => {
        if (edits.has(method) || (method === 'bulkAction' && resolved.updatedCount > 0)) options.invalidateRecall?.()
        const shouldRefresh = method === 'knowledgePromote' || method === 'knowledgeSave' && resolved?.saved !== false ||
          method === 'knowledgeSync' && backend.config?.obsidian?.autoSync !== true
        if (shouldRefresh) {
          try { backend.refreshKnowledge?.() } catch { /* Note edits stay successful if derived lookup refresh fails. */ }
        }
        if (!sessionPoll) logCall({ at, method, ok: true, size: sizeOf(resolved) })
        return resolved
      }
      const failure = error => {
        logCall({ at, method, ok: false, error: messageOf(error) })
        throw error
      }
      try {
        if (!sessionPoll) backend.synchronize?.()
        const value = operation(input)
        return value !== null && typeof value === 'object' && typeof value.then === 'function'
          ? value.then(success, failure) : success(value)
      } catch (error) {
        return failure(error)
      }
    }
  }
  return backend
}

/**
 * Mark every endpoint on the prototype, then construct the Remote service.
 * Marking first keeps a failed binding from registering a half-service.
 * @param {object} ctx Cordis context owning the service
 * @param {object} backend contract operations
 * @param {AbortSignal} [signal] Disposed activation
 */
export async function bindTypertRemote(ctx, backend, signal) {
  const protocol = await import(TYPERT_PROTOCOL)
  signal?.throwIfAborted()
  const { Remote, TypertRemoteService } = protocol
  if (typeof Remote !== 'function' || typeof TypertRemoteService !== 'function') {
    throw new Error(`${TYPERT_PROTOCOL} does not export Remote/TypertRemoteService`)
  }

  class PanelRemote extends TypertRemoteService {
    constructor(context, delegate) {
      super(context, PANEL_SERVICE)
      this.delegate = delegate
    }
  }

  // A prototype-only receiver satisfies the decorator initializer's
  // `Object.getPrototypeOf(this)` without constructing the service first.
  const receiver = Object.create(PanelRemote.prototype)
  for (const method of PANEL_METHODS) {
    // Typert reflects the literal argument name and expects a class method.
    const implementation = { async [method](input) { return this.delegate[method](input) } }[method]
    Object.defineProperty(PanelRemote.prototype, method, {
      value: implementation, writable: true, configurable: true,
    })
    Remote(method)(implementation, {
      private: false,
      static: false,
      name: method,
      addInitializer: (initializer) => initializer.call(receiver),
    })
  }

  return new PanelRemote(ctx, backend)
}

function sendJson(response, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new PanelInputError('request body is too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new PanelInputError('request body is not valid JSON'))
      }
    })
    request.on('error', (error) => reject(error))
  })
}

/**
 * Dispatch one wire request against the backend. Also the unit-tested seam for
 * the fallback transport.
 * @param {object} backend
 * @param {unknown} method
 * @param {unknown} input
 */
export async function dispatchPanel(backend, method, input) {
  if (typeof method !== 'string' || !PANEL_METHODS.includes(method)) {
    throw new PanelInputError(`unknown panel method: ${JSON.stringify(method)}`)
  }
  return backend[method](input)
}

/**
 * One raw HTTP exchange of the fallback transport: `POST {method, input}` and
 * always a JSON envelope, so the client has one parsing path.
 */
export async function handlePanelRequest(backend, request, response) {
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' })
    response.end()
    return
  }
  try {
    const payload = await readJsonBody(request)
    const body = payload !== null && typeof payload === 'object' ? payload : {}
    const value = await dispatchPanel(backend, body.method, body.input)
    sendJson(response, { ok: true, value })
  } catch (error) {
    sendJson(response, {
      ok: false,
      error: {
        code: error instanceof PanelInputError ? 'invalid-input' : 'internal',
        message: messageOf(error),
      },
    })
  }
}

/**
 * Register the fallback route and publish its path to the page.
 * @param {object} ctx
 * @param {object} backend
 */
export function bindWebServerPanel(ctx, backend) {
  const server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  if (server === undefined || server === null || typeof server.register !== 'function') {
    throw new Error('webServer service is not mounted')
  }
  const token = randomUUID().replace(/-/gu, '')
  const path = `/dsh-memory/${token}`
  const removeRoute = server.register({
    kind: 'exact',
    path,
    handler: (request, response) => handlePanelRequest(backend, request, response),
  })
  let removeInjection
  try {
    removeInjection = ctx.on('webserver/index-inject', (table) => {
      if (!Array.isArray(table)) return
      table.push({ kind: 'global', name: PANEL_BOOT_GLOBAL, value: { transport: 'web-server', path } })
    })
  } catch (error) {
    try {
      removeRoute?.()
    } catch {
      // The route disposer is advisory on a failed registration path.
    }
    throw error
  }
  const dispose = () => {
    try {
      removeInjection?.()
    } catch {
      // Disposal is best effort; the owning fiber is going away either way.
    }
    try {
      removeRoute?.()
    } catch {
      // Disposal is best effort; the owning fiber is going away either way.
    }
  }
  try {
    ctx.effect(() => dispose, 'dsh-memory.panel-rpc.webserver')
  } catch (error) {
    dispose()
    throw error
  }
  return { transport: 'web-server', path, dispose }
}

/**
 * Wire the panel transport once per plugin activation. Never rejects: a Host
 * without either carrier keeps capture/recall working and the panel reports
 * the unavailable state in the browser.
 * @param {object} ctx
 * @param {{ store: object, index: object, config: object, root?: string }} options
 * @param {AbortSignal} [signal] Disposed activation
 * @returns {Promise<{ transport: 'typert' | 'web-server' | 'unavailable', reason?: string }>}
 */
export async function wirePanel(ctx, options, signal) {
  const backend = createPanelBackend(options)
  let typertError
  try {
    await bindTypertRemote(ctx, backend, signal)
    return { transport: 'typert' }
  } catch (error) {
    if (signal?.aborted) return { transport: 'unavailable', reason: 'disposed' }
    typertError = error
  }
  try {
    const fallback = bindWebServerPanel(ctx, backend)
    ctx.logger?.warn?.(
      `[dsh-memory] Settings panel uses the webServer fallback because the Typert Remote binding failed: ${messageOf(typertError)}`,
    )
    return { transport: fallback.transport, path: fallback.path }
  } catch (error) {
    const reason = `Typert Remote: ${messageOf(typertError)}; webServer fallback: ${messageOf(error)}`
    ctx.logger?.warn?.(`[dsh-memory] Settings panel RPC unavailable (${reason})`)
    return { transport: 'unavailable', reason }
  }
}
