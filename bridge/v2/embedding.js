// 2.x host transport retained for asset import, retries and cancellation.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, constants as flags } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { join, dirname, resolve as resolvePath } from 'node:path'
import { homedir } from 'node:os'
import { Worker } from 'node:worker_threads'

export const EMBEDDING_MODEL = 'multilingual-e5-small-761b726-v1'
export const defaultModelDirectory = () => join(homedir(), '.cache', 'dsh-memory', 'models', EMBEDDING_MODEL)
const base = 'https://huggingface.co/Xenova/multilingual-e5-small/resolve/761b726dd34fb83930e26aab4e9ac3899aa1fa78/'
const assets = [
  ['tokenizer.json', 17082730, '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39'],
  ['tokenizer_config.json', 443, 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b'],
  ['onnx/model_quantized.onnx', 118308185, 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193'],
]
const basename = name => name.split('/').at(-1)
const abortError = () => Object.assign(new Error('模型准备已取消'), { name: 'AbortError' })
const checkAbort = signal => { if (signal?.aborted) throw abortError() }

async function hashFile(file, expectedSize, expectedDigest, signal) {
  checkAbort(signal)
  let info
  try { info = await lstat(file) } catch { return false }
  if (!info.isFile() || info.isSymbolicLink() || info.size !== expectedSize) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  return hash.digest('hex') === expectedDigest
}

// A partial model is mutable. Never follow a redirected download, or write
// through an extra hard link. Recheck the open descriptor before writing.
async function writableInfo(path) {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('本地模型文件路径已变化')
  return info
}

async function resumeFile(path, offset) {
  const previous = await writableInfo(path)
  if ((previous?.size ?? 0) !== offset) throw new Error('本地模型分段已变化')
  const mode = flags.O_WRONLY | (flags.O_NOFOLLOW ?? 0) |
    (previous ? flags.O_APPEND : flags.O_CREAT | flags.O_EXCL)
  const file = await open(path, mode, 0o600)
  try {
    const current = await file.stat()
    const entry = await writableInfo(path)
    if (!current.isFile() || current.nlink !== 1 || current.size !== offset ||
        entry?.dev !== current.dev || entry.ino !== current.ino ||
        (previous && (previous.ino !== current.ino || previous.dev !== current.dev))) {
      throw new Error('本地模型分段已变化')
    }
    return file
  } catch (error) { await file.close(); throw error }
}

async function withDownloadLock(dir, operation) {
  const lock = join(dir, 'download.lock')
  let owned
  try { owned = await open(lock, 'wx', 0o600) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    const info = await writableInfo(lock)
    const pid = info && info.size < 32 ? Number(await readFile(lock, 'utf8').catch(() => '0')) : 0
    if (pid > 0) { try { process.kill(pid, 0) } catch (probe) { if (probe.code === 'ESRCH') await unlink(lock).catch(() => {}) } }
    throw new Error('本地语义模型正在另一进程准备，稍后自动检查')
  }
  try {
    await owned.writeFile(String(process.pid))
    return await operation()
  } finally {
    const info = await owned.stat().catch(() => null)
    await owned.close()
    const current = await lstat(lock).catch(() => null)
    if (info && info.dev === current?.dev && info.ino === current.ino) await unlink(lock).catch(() => {})
  }
}

function retryableRangeError(message, restart = false) {
  return Object.assign(new Error(message), { restart })
}

async function filePrefixHash(file, size, signal) {
  const hash = createHash('sha256')
  let length = 0
  if (size > 0) for await (const chunk of createReadStream(file, { signal })) { hash.update(chunk); length += chunk.length }
  return { hash, length }
}

export async function promoteCompletePart(part, file, size, expectedDigest, signal) {
  if (await hashFile(file, size, expectedDigest, signal)) return true
  if (!await hashFile(part, size, expectedDigest, signal)) return false
  await writableInfo(part)
  checkAbort(signal)
  await rename(part, file)
  return true
}

async function writeAll(handle, chunk) {
  let offset = 0
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, null)
    if (bytesWritten <= 0) throw new Error('语义模型文件写入未完成')
    offset += bytesWritten
  }
}

/** Only public pinned model assets leave the machine; memory text never enters fetch. */
export async function ensureEmbeddingModel(dir, { allowDownload = false, signal, onState = () => {} } = {}) {
  const missing = []
  for (const asset of assets) if (!await hashFile(join(dir, basename(asset[0])), asset[1], asset[2], signal)) missing.push(asset)
  if (!missing.length) { onState({ state: 'ready', progress: { asset: null, downloaded: 0, total: 0 } }); return dir }
  if (!allowDownload) throw new Error('本地语义模型尚未下载')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return withDownloadLock(dir, async () => {
    for (const asset of missing) {
      checkAbort(signal)
      const [name, size, expectedDigest] = asset
      const file = join(dir, basename(name)), part = file + '.part'
      await writableInfo(part)
      if (await hashFile(file, size, expectedDigest, signal)) continue
      if (await promoteCompletePart(part, file, size, expectedDigest, signal)) {
        onState({ state: 'asset-ready', progress: { asset: basename(name), downloaded: size, total: size } })
        continue
      }
      let forceFull = false, completed = false
      for (let attempt = 1; attempt <= 3 && !completed; attempt++) {
        checkAbort(signal)
        let offset = (await writableInfo(part))?.size ?? 0
        if (offset >= size) { await unlink(part).catch(() => {}); offset = 0 }
        if (forceFull) { await unlink(part).catch(() => {}); offset = 0; forceFull = false }
        const prefix = await filePrefixHash(part, offset, signal)
        offset = prefix.length
        const progress = (downloaded, state = 'downloading') => onState({ state, progress: { asset: basename(name), downloaded, total: size, attempt } })
        progress(offset)
        let handle
        try {
          const response = await fetch(base + name + '?download=true', {
            ...(offset > 0 ? { headers: { Range: `bytes=${offset}-` } } : {}),
            signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(300000)]),
          })
          if (offset > 0 && response.status === 200) {
            // Some mirrors ignore Range. Start over from byte zero using this body.
            offset = 0
            prefix.hash.destroy?.()
            await unlink(part).catch(() => {})
          } else if (!response.ok) {
            throw new Error(`语义模型下载失败：HTTP ${response.status}`)
          } else if (offset > 0) {
            const range = response.headers.get('content-range')
            const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(range ?? '')
            if (response.status !== 206 || !match || Number(match[1]) !== offset || Number(match[2]) !== size - 1 || Number(match[3]) !== size) {
              throw retryableRangeError('模型服务器续传范围不匹配', true)
            }
          } else if (response.status !== 200) {
            throw new Error(`语义模型下载失败：HTTP ${response.status}`)
          }
          if (!response.body) throw new Error('语义模型下载没有响应内容')
          const hash = offset === 0 ? createHash('sha256') : prefix.hash
          handle = await resumeFile(part, offset)
          let downloaded = offset
          for await (const chunk of response.body) {
            checkAbort(signal)
            downloaded += chunk.length
            if (downloaded > size) throw retryableRangeError('语义模型文件大小超出预期', true)
            await writeAll(handle, chunk)
            hash.update(chunk)
            progress(downloaded)
          }
          await handle.close(); handle = null
          if (downloaded < size) throw new Error('语义模型下载中断，已保存可续传部分')
          if (hash.digest('hex') !== expectedDigest) throw retryableRangeError('语义模型文件校验失败', true)
          if (!await hashFile(part, size, expectedDigest, signal)) throw retryableRangeError('语义模型落盘校验失败', true)
          checkAbort(signal)
          await rename(part, file)
          completed = true
          progress(size, 'asset-ready')
        } catch (error) {
          await handle?.close().catch(() => {})
          if (signal?.aborted || error?.name === 'AbortError') throw abortError()
          if (error.restart) { await unlink(part).catch(() => {}); forceFull = true }
          if (attempt === 3) throw error
          await new Promise(resolve => setTimeout(resolve, attempt * 250))
        }
      }
    }
    onState({ state: 'ready', progress: { asset: null, downloaded: 0, total: 0 } })
    return dir
  })
}

/** Copy only the fixed, hash-pinned files from a user-selected offline folder. */
export async function importEmbeddingModel(sourceDir, targetDir, { signal, onState = () => {} } = {}) {
  if (typeof sourceDir !== 'string' || sourceDir.trim() === '') throw new Error('请选择模型文件夹')
  await mkdir(targetDir, { recursive: true, mode: 0o700 })
  return withDownloadLock(targetDir, async () => {
    for (const [name, size, expectedDigest] of assets) {
      checkAbort(signal)
      const source = join(sourceDir, basename(name)), target = join(targetDir, basename(name))
      if (await hashFile(target, size, expectedDigest, signal)) continue
      onState({ state: 'importing', progress: { asset: basename(name), downloaded: 0, total: size } })
      if (!await hashFile(source, size, expectedDigest, signal)) throw new Error('离线模型文件缺失或校验失败')
      checkAbort(signal)
      const temporary = target + '.' + randomUUID() + '.import'
      await copyFile(source, temporary, flags.COPYFILE_EXCL)
      try {
        checkAbort(signal)
        if (!await hashFile(temporary, size, expectedDigest, signal)) throw new Error('离线模型文件在导入时发生变化')
        if (!await hashFile(target, size, expectedDigest, signal)) {
          checkAbort(signal)
          await rename(temporary, target)
        }
      } finally { await unlink(temporary).catch(() => {}) }
      onState({ state: 'importing', progress: { asset: basename(name), downloaded: size, total: size } })
    }
    onState({ state: 'ready', progress: { asset: null, downloaded: 0, total: 0 } })
    return targetDir
  })
}

export class LocalEmbedding {
  #options
  #worker = null
  #workerTimer = null
  #startupReject = null
  #starting = null
  #pending = new Map()
  #sequence = 0
  #abort = new AbortController()
  #disposed = false
  #generation = 0
  #modelDir
  #warmAttempted = false
  state = 'idle'
  error = null
  progress = null

  constructor(options = {}) { this.#options = options; this.#modelDir = options.modelDir ?? defaultModelDirectory() }

  // Verify and load installed weights in one worker, even while the host is
  // busy starting. A foreground caller shares it and can still recover a miss.
  async warmLocal() {
    if (this.#warmAttempted || this.#disposed || this.#starting || this.state !== 'idle') return
    this.#warmAttempted = true
    if (!this.#options.ensureModel) return this.#start(this.#modelDir, true)
    const generation = this.#generation
    const ensure = this.#options.ensureModel ?? ensureEmbeddingModel
    let directory
    try { directory = await ensure(this.#modelDir, { allowDownload: false, signal: this.#abort.signal }) }
    catch { return }
    if (!directory || generation !== this.#generation || this.#disposed || this.state !== 'idle') return
    await this.#start(directory)
  }

  async #start(directory, checkLocal = false) {
    if (this.#disposed) throw new Error('embedding disposed')
    if (this.state === 'ready' && this.#worker) return
    const generation = this.#generation
    if (this.#starting) {
      const available = await this.#starting
      if (generation !== this.#generation || this.#disposed) throw abortError()
      if (available === false) return this.#start()
      return
    }
    this.state = 'preparing'
    this.error = null
    this.#starting = (async () => {
      const ensureModel = this.#options.ensureModel ?? ensureEmbeddingModel
      const modelDir = directory ?? await ensureModel(this.#modelDir, {
        allowDownload: this.#options.allowDownload, signal: this.#abort.signal,
        onState: value => {
          if (generation !== this.#generation) return
          this.state = value.state
          this.progress = value.progress ?? null
        },
      })
      if (generation !== this.#generation || this.#disposed) throw abortError()
      return new Promise((resolve, reject) => {
        const workerFactory = this.#options.workerFactory ?? ((directory) => new Worker(new URL('./embedding-worker.js', import.meta.url), { workerData: { modelDir: directory, checkLocal, runtime: this.#options.runtime??join(process.resourcesPath??resolvePath(dirname(process.execPath),'../Resources'),'app.asar.unpacked/dsh/node_modules/sherpa-onnx-darwin-x64/libonnxruntime.dylib') } }))
        const worker = this.#worker = workerFactory(modelDir, { checkLocal })
        worker.unref()
        this.state = 'loading'
        this.#workerTimer = setTimeout(() => { reject(new Error('本地语义模型加载超时')); worker.terminate() }, 30000)
        this.#startupReject = error => {
          clearTimeout(this.#workerTimer); this.#workerTimer = null
          this.#startupReject = null
          reject(error)
        }
        worker.on('message', message => {
          if (generation !== this.#generation || worker !== this.#worker) return
          if (checkLocal && message.missing) {
            clearTimeout(this.#workerTimer); this.#workerTimer = null; this.#startupReject = null
            this.#worker = null
            this.state = 'idle'
            resolve(false)
            return
          }
          if (message.ready) {
            clearTimeout(this.#workerTimer); this.#workerTimer = null; this.#startupReject = null
            this.state = 'ready'; this.progress = null; resolve(); return
          }
          const pending = this.#pending.get(message.id)
          if (!pending) return
          this.#pending.delete(message.id); clearTimeout(pending.timer)
          if (message.error) pending.reject(new Error(message.error)); else pending.resolve(message.vectors)
        })
        const fail = error => {
          if (generation !== this.#generation || worker !== this.#worker) return
          clearTimeout(this.#workerTimer); this.#workerTimer = null
          this.#startupReject = null
          this.state = 'failed'; this.error = error.message; reject(error)
          for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
          this.#pending.clear()
        }
        worker.on('error', fail)
        worker.on('exit', code => { if (code !== 0) fail(new Error(`本地语义进程已退出 (${code})`)) })
      })
    })().catch(error => {
      if (generation === this.#generation && error?.name !== 'AbortError') { this.state = 'failed'; this.error = error.message }
      throw error
    }).finally(() => { if (generation === this.#generation) this.#starting = null })
    return this.#starting
  }

  prepare() { return this.#start() }

  async importModel(sourceDir) {
    const previous = this.#starting
    this.cancel()
    await previous?.catch(() => {})
    const importModel = this.#options.importModel ?? importEmbeddingModel
    await importModel(sourceDir, this.#modelDir, {
      signal: this.#abort.signal,
      onState: value => { this.state = value.state; this.progress = value.progress ?? null },
    })
    return this.#start()
  }

  cancel() {
    if (this.#disposed) return
    this.#generation++
    this.#abort.abort()
    this.#abort = new AbortController()
    clearTimeout(this.#workerTimer); this.#workerTimer = null
    this.#startupReject?.(abortError()); this.#startupReject = null
    this.#worker?.terminate(); this.#worker = null
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(abortError()) }
    this.#pending.clear()
    this.#starting = null
    this.state = 'idle'; this.error = null; this.progress = null
  }

  async embed(texts, mode = 'passage', { signal } = {}) {
    checkAbort(signal)
    await this.#start()
    checkAbort(signal)
    if (this.#disposed || this.state !== 'ready') throw new Error(this.error ?? 'embedding unavailable')
    // Rust may be running an inference request. A per-request flag is visible
    // between requests without waiting behind older worker port messages.
    const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    let onAbort
    try {
      return await new Promise((resolve, reject) => {
        const id = ++this.#sequence
        const stop = error => {
          if (!this.#pending.delete(id)) return
          Atomics.store(cancelled, 0, 1)
          clearTimeout(timer)
          reject(error)
        }
        const timer = setTimeout(() => stop(new Error('本地语义计算超时')), 30000)
        this.#pending.set(id, { resolve, reject, timer })
        onAbort = () => stop(abortError())
        signal?.addEventListener('abort', onAbort, { once: true })
        try { this.#worker.postMessage({ id, cancelled, texts: texts.map(text => `${mode}: ${text}`) }) }
        catch (error) { stop(error) }
      })
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  dispose() {
    if (this.#disposed) return
    this.cancel()
    this.#disposed = true
  }
}
