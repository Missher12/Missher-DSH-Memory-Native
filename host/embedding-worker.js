/** Pure WASM in a worker: no unsigned native addons and no conversation network I/O. */
import { parentPort, workerData } from 'node:worker_threads'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureEmbeddingModel } from './embedding.js'
import * as ort from '../vendor/embedding/ort.wasm.min.mjs'

let tokenizer, session
async function load() {
  if (workerData.checkLocal) {
    const found = await ensureEmbeddingModel(workerData.modelDir, { allowDownload: false }).catch(() => null)
    if (!found) {
      parentPort.postMessage({ missing: true })
      return
    }
  }
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmPaths = {
    mjs: new URL('../vendor/embedding/ort-wasm-simd-threaded.mjs', import.meta.url),
    wasm: new URL('../vendor/embedding/ort-wasm-simd-threaded.wasm', import.meta.url),
  }
  globalThis[Symbol.for('onnxruntime')] = ort
  const { XLMRobertaTokenizer } = await import('../vendor/embedding/transformers.min.mjs')
  tokenizer = new XLMRobertaTokenizer(JSON.parse(readFileSync(join(workerData.modelDir, 'tokenizer.json'))),
    JSON.parse(readFileSync(join(workerData.modelDir, 'tokenizer_config.json'))))
  session = await ort.InferenceSession.create(new Uint8Array(readFileSync(join(workerData.modelDir, 'model_quantized.onnx'))),
    { executionProviders: ['wasm'], graphOptimizationLevel: 'all' })
  parentPort.on('message', enqueue)
  parentPort.postMessage({ ready: true })
}

async function embed(text, cancelled) {
  const tokens = tokenizer(text, { truncation: false }), ids = tokens.input_ids.data
  const vector = new Float32Array(384)
  // Cover every token; unusually long Unicode input must not lose its tail.
  let windows = 0
  for (let from = 1; from < ids.length - 1; from += 448) {
    if (Atomics.load(cancelled, 0)) return null
    const body = ids.slice(from, Math.min(ids.length - 1, from + 510))
    const inputIds = new BigInt64Array(body.length + 2)
    inputIds[0] = ids[0]; inputIds.set(body, 1); inputIds[inputIds.length - 1] = ids[ids.length - 1]
    const dims = [1, inputIds.length], feeds = {
      input_ids: new ort.Tensor('int64', inputIds, dims),
      attention_mask: new ort.Tensor('int64', new BigInt64Array(inputIds.length).fill(1n), dims),
      token_type_ids: new ort.Tensor('int64', new BigInt64Array(inputIds.length), dims),
    }
    const output = await session.run(feeds), hidden = output.last_hidden_state
    for (let n = 0; n < inputIds.length; n++) for (let d = 0; d < 384; d++) vector[d] += hidden.data[n * 384 + d] / inputIds.length
    for (const tensor of Object.values(output)) tensor.dispose()
    for (const tensor of Object.values(feeds)) tensor.dispose()
    windows++
    if (from + 510 >= ids.length - 1) break
  }
  if (!windows) throw new Error('empty embedding input')
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  if (!Number.isFinite(norm) || norm === 0) throw new Error('invalid embedding output')
  return Array.from(vector, value => value / norm)
}

let queue = Promise.resolve()
function enqueue(message) {
  queue = queue.then(async () => {
    try {
      const { id, texts, cancelled } = message
      const vectors = [], batch = new Map()
      for (const text of texts) {
        if (Atomics.load(cancelled, 0)) return
        if (!batch.has(text)) batch.set(text, await embed(text, cancelled))
        vectors.push(batch.get(text))
      }
      if (!Atomics.load(cancelled, 0)) parentPort.postMessage({ id, vectors })
    } catch (error) { parentPort.postMessage({ id: message.id, error: error.message }) }
  })
}
await load()
