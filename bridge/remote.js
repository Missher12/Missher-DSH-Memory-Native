import {randomUUID} from 'node:crypto'
import {attachAssets} from './assets.js'
import {PANEL_RESULT_TYPES} from '../host/panel-methods.js'
export const PANEL_PACKAGE='@missher/dsh-memory'
export const PANEL_METHODS=Object.freeze(Object.keys(PANEL_RESULT_TYPES))
export function createPanelBackend({lookup,engine,life=new AbortController(),schedule,pump,semantic}){
 const panel=Object.fromEntries(PANEL_METHODS.map(method=>[method,async(input={})=>{
  const session=await lookup(input?.sessionId)
  const transfer=method==='stats'?assetStatus?.():undefined
  // Full SQLite integrity checks on a million-row snapshot can exceed
  // the ordinary RPC timeout. This only extends the manual backup request.
  const timeout=method==='backup'?600_000:undefined
  const result=await engine.request('panel',{method,input,session,transfer:transfer?.state},life.signal,timeout)
  if(transfer && result?.semantic?.state===transfer.state)result.semantic.progress=transfer.progress
  if(method==='updateSettings')schedule(result?.settings?.captureEnabled)
  if(method==='captureRetry')void pump()
  return result
 }]))
 const assetStatus=attachAssets(panel,semantic,life.signal)
 return panel
}
const PANEL_SERVICE='dshMemory'
export class PanelInputError extends Error{}

/** The pre-3.0 synchronous host can supply its own session, index and
 * settings callbacks. Rust still validates patches and computes each page.
 * In particular, a widget read must never open the entire store. */
export function bindLegacyPanel(options,request,inspect){
 const backend={...options}
 const reduce=(action,input,records)=>inspect('portable',{action,input,records})
 for(const method of PANEL_METHODS)backend[method]=(input={})=>{
  if(method==='stats'&&input.sessionOnly===true){
   return Promise.resolve(backend.getSessionProjectKey?.(input.sessionId)).then(async key=>{
    const allowed=!!(input.sessionId&&key&&(!input.projectKey||key===input.projectKey))
    return {injectEnabled:backend.config?.inject?.enabled!==false,
     contextUsage:allowed?await backend.getContextUsage?.(input.sessionId)??null:null,
     lastRecall:allowed?await backend.getLastRecallAsync?.(input,key)??null:null}
   })
  }
  if(method==='memoryReview'&&backend.reviews?.read){
   return Promise.resolve(backend.reviews.read()).then(summary=>reduce('reviewPage',input,summary.review))
  }
  if(method==='knowledgeGraph'&&backend.getGraphRecords){
   const preview=backend.getGraphRecords()
   const rows=preview.total>preview.records.length?backend.store.listAll():preview.records
   return reduce('knowledgeGraph',input,rows.map(v=>({...v,revision:v.revision??1})))
  }
  if(method==='updateSettings'&&backend.applySettings){
   const {patch,expected}=reduce('settingsPatch',input)
   const result=backend.applySettings(patch,expected??undefined)
   if(!result?.settingsConflict)return {settings:result}
   const currentValues=Object.fromEntries(result.conflicts.map(({field})=>[
    field,field==='obsidianVaultPath'?result.current[field]??'':result.current[field],
   ]))
   return {conflict:true,currentValues,conflicts:result.conflicts}
  }
  if(method==='captureStatus'&&backend.getCaptureStatus)return backend.getCaptureStatus(input)
  if(method==='captureRetry'&&backend.retryCapture){
   if(!/^cap_[0-9a-f]{24}$/.test(input.taskId))throw new PanelInputError('invalid task ID')
   return backend.retryCapture(input.taskId,input)
  }
  const result=request(backend.store,method,input)
  if(method==='stats'){
   for(const [field,get] of [['lastInjection','getLastInjection'],['lastExtraction','getLastExtraction'],['lastRecall','getLastRecall']]){
    if(backend[get])result[field]=backend[get](input)??null
   }
   if(backend.getCaptureStatus)result.capture=backend.getCaptureStatus().counts
  }
  if(method==='removeMemory'||method==='purgeMemory')backend.index?.remove?.(input.id)
  if(['update','restoreMemory','restoreRevision'].includes(method)&&result?.record)backend.index?.upsert?.(result.record)
  return result
 }
 return backend
}
/** Injection global the web-server fallback writes for the Client half. */
export const PANEL_BOOT_GLOBAL = '__DSH_MEMORY__'
/** Maximum accepted JSON request body of the fallback route. */
const MAX_BODY_BYTES = 256 * 1024
/** Typert protocol package; imported lazily so a Host-only load never needs it. */
const TYPERT_PROTOCOL = '@deepseek-ai/dsh-typert-protocol'

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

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
  try{return await backend[method](input)}
  catch(error){
    if(error.message==='task not found')throw new PanelInputError(error.message)
    throw error
  }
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
  const backend = options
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
