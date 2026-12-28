// DSH owns file selection, transfer progress and cancellation. Every model
// file is independently verified by the native worker before inference.
import { dirname, isAbsolute } from 'node:path'
import { lstat } from 'node:fs/promises'
import { createRequire } from 'node:module'

async function checkDirectory(dir) {
  if (!dir || !isAbsolute(dir)) throw Error('请选择模型目录')
  for (let p = dir; dirname(p) !== p; p = dirname(p)) {
    const info = await lstat(p).catch(e => { if (e.code !== 'ENOENT') throw e })
    if (info && (!info.isDirectory() || info.isSymbolicLink())) throw Error('无效的本地模型目录')
  }
}

export function attachAssets(panel, config, lifetime) {
  if (!config?.modelDir || config.enabled === false) return
  const native = panel.semanticModel
  let active, failure, settled = Promise.resolve()
  const current = () => active?.state ?? failure

  async function transfer(job, files, signal) {
    signal.throwIfAborted()
    // Resolve this profile before any asset request, even for local files.
    const status = await native({ action: 'status' })
    if (status?.state === 'disabled') return
    signal.throwIfAborted()
    await checkDirectory(config.modelDir)
    if (job.source) await checkDirectory(job.source)
    signal.throwIfAborted()
    const options = { signal, allowDownload: config.allowDownload === true, onState(update) {
      // Neither a completed file nor a verified directory is a ready index.
      if (update.state === 'ready' || update.state === 'asset-ready') return
      job.state = { ...job.state, ...update }
    } }
    if (job.source) await files.importEmbeddingModel(job.source, config.modelDir, options)
    else await files.ensureEmbeddingModel(config.modelDir, options)
    signal.throwIfAborted()
    job.commit = native({ action: 'import', sourceDir: config.modelDir })
    await job.commit
  }

  panel.semanticModel = async (input = {}) => {
    const action = input.action ?? 'status'
    if (action === 'status') return current() ?? native({ action })
    if (action === 'cancel') {
      const pending = active
      pending?.abort.abort()
      active = failure = undefined
      // Stop a worker that was already handed the files before this cancel.
      const stop = () => native({ action })
      const result = pending?.commit ? pending.commit.then(stop, stop) : stop()
      settled = Promise.allSettled([settled, result]).then(() => {})
      return result
    }
    if (!['prepare', 'retry', 'import'].includes(action)) throw Error('未知的模型操作')
    const source = action === 'import' && typeof input.sourceDir === 'string' ? input.sourceDir.trim() : ''
    if (action === 'import' && (!source || source.length > 4096 || !isAbsolute(source))) throw Error('请选择模型目录')
    if (active && (action === 'prepare' || (active.action === action && active.source === source))) return active.state

    lifetime.throwIfAborted()
    const files = createRequire(import.meta.url)('./v2/embedding.js')
    active?.abort.abort()
    failure = undefined
    const state = { model: files.EMBEDDING_MODEL, state: source ? 'importing' : 'preparing', progress: null, error: null }
    const job = active = { action, source, state, abort: new AbortController() }
    const signal = AbortSignal.any([lifetime, job.abort.signal])
    // The panel must be able to cancel a long transfer. A replacement waits
    // for the old file lock, but the RPC itself never waits for the bytes.
    settled = settled.then(() => transfer(job, files, signal)).catch(() => {
      if (active === job && !signal.aborted) failure = { ...state, state: 'failed', error: 'model-preparation-failed' }
    }).finally(() => {
      if (active === job) active = undefined
    })
    return state
  }
  return current
}
