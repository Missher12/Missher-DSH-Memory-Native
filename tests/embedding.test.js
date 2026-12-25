import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { ensureEmbeddingModel, LocalEmbedding, promoteCompletePart } from '../host/embedding.js'

class WorkerFixture extends EventEmitter {
  constructor(ready = true) {
    super();this.terminated=false
    if(ready)setImmediate(()=>this.emit('message',{ready:true}))
  }
  unref() {}
  postMessage({id,texts}) { setImmediate(()=>this.emit('message',{id,vectors:texts.map(()=>[1])})) }
  terminate() { this.terminated=true;return Promise.resolve(0) }
}

test('model download resumes a validated partial offset and stops after bounded retries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-resume-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const part = join(dir, 'tokenizer.json.part')
  writeFileSync(part, 'x')
  const originalFetch = globalThis.fetch
  const ranges = [], progress = []
  globalThis.fetch = async (_url, options) => {
    ranges.push(options.headers?.Range ?? null)
    return new Response('offline fixture', { status: 502 })
  }
  try {
    await assert.rejects(() => ensureEmbeddingModel(dir, { allowDownload: true, onState: value => progress.push(value) }), /HTTP 502/u)
    assert.deepEqual(ranges, ['bytes=1-', 'bytes=1-', 'bytes=1-'])
    assert.equal(readFileSync(part, 'utf8'), 'x')
    assert.ok(progress.some(value => value.progress?.asset === 'tokenizer.json' && value.progress.downloaded === 1))
  } finally { globalThis.fetch = originalFetch }
})

test('cancelled model preparation leaves an existing partial file untouched', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-cancel-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const part = join(dir, 'tokenizer.json.part')
  writeFileSync(part, 'partial')
  const controller = new AbortController();controller.abort()
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => { requests++;throw new Error('unexpected network request') }
  try {
    await assert.rejects(() => ensureEmbeddingModel(dir, { allowDownload: true, signal: controller.signal }), { name: 'AbortError' })
    assert.equal(requests, 0)
    assert.equal(readFileSync(part, 'utf8'), 'partial')
  } finally { globalThis.fetch = originalFetch }
})

test('a complete verified partial file is promoted without a network request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-complete-part-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bytes = Buffer.from('complete pinned model fixture'), part = join(dir, 'asset.part'), file = join(dir, 'asset')
  writeFileSync(part, bytes)
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => { requests++;throw new Error('unexpected network request') }
  try {
    const promoted = await promoteCompletePart(part, file, bytes.length, createHash('sha256').update(bytes).digest('hex'))
    assert.equal(promoted,true)
    assert.equal(readFileSync(file).toString(),bytes.toString())
    assert.equal(requests,0)
  } finally { globalThis.fetch = originalFetch }
})

test('ready worker is reused across embeddings; cancelling a loading worker settles preparation', async () => {
  let workers = 0
  const embedding = new LocalEmbedding({ ensureModel: async dir => dir, workerFactory: () => { workers++;return new WorkerFixture() } })
  try {
    await embedding.embed(['one'],'query')
    await embedding.embed(['two'],'query')
    assert.equal(workers,1)
    let worker
    embedding.cancel()
    embedding.dispose()

    const loading = new LocalEmbedding({ ensureModel: async dir => dir, workerFactory: () => { worker=new WorkerFixture(false);return worker } })
    const pending = loading.prepare()
    await new Promise(resolve => setImmediate(resolve))
    loading.cancel()
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal(worker.terminated,true)
  } finally { embedding.dispose() }
})

test('disposing aborts preparation and offline import waits for the old download to release', async () => {
  let aborted = false, calls = 0, importedAfterAbort = false, worker
  const embedding = new LocalEmbedding({
    ensureModel: async (dir, {signal}) => {
      calls++
      if (calls === 1) return new Promise((_resolve,reject) => signal.addEventListener('abort',() => {
        aborted=true;setTimeout(()=>reject(Object.assign(new Error('cancelled'),{name:'AbortError'})),15)
      },{once:true}))
      return dir
    },
    importModel: async () => { importedAfterAbort=aborted },
    workerFactory: () => { worker=new WorkerFixture();return worker },
  })
  const first=embedding.prepare()
  await new Promise(resolve=>setImmediate(resolve))
  const imported=embedding.importModel('/chosen/offline-model')
  await assert.rejects(first,{name:'AbortError'})
  await imported
  assert.equal(importedAfterAbort,true)
  assert.equal(calls,2)
  assert.equal(embedding.state,'ready')
  embedding.dispose()

  let signalAborted=false
  const downloading=new LocalEmbedding({ ensureModel: async (_dir,{signal}) => new Promise((_resolve,reject) => signal.addEventListener('abort',() => {
    signalAborted=true;reject(Object.assign(new Error('cancelled'),{name:'AbortError'}))
  },{once:true})) })
  const preparation=downloading.prepare()
  await new Promise(resolve=>setImmediate(resolve))
  downloading.dispose()
  await assert.rejects(preparation,{name:'AbortError'})
  assert.equal(signalAborted,true)
  assert.equal(worker.terminated,true)
})

test('aborting one in-flight embedding batch discards its late answer without stopping the worker or a neighbor', async t => {
  const sent = []
  const worker = new WorkerFixture(false)
  worker.postMessage = message => { sent.push(message) }
  const engine = new LocalEmbedding({ ensureModel: async dir => dir, workerFactory: () => worker })
  t.after(() => engine.dispose())
  const start = engine.prepare()
  await new Promise(resolve => setImmediate(resolve))
  worker.emit('message', {ready:true})
  await start
  for (const n of [1, 2, 8, 17]) {
    const controller = new AbortController()
    const abandoned = engine.embed(Array(n).fill('older'), 'query', {signal:controller.signal})
    const sibling = engine.embed(['current'], 'query')
    await new Promise(resolve => setImmediate(resolve))
    const [previous, current] = sent.splice(0)
    const aborted = assert.rejects(abandoned, {name:'AbortError'})
    controller.abort()
    worker.emit('message', {id:previous.id,vectors:[[1]]})
    worker.emit('message', {id:current.id,vectors:[[2]]})
    await aborted
    assert.equal(Atomics.load(previous.cancelled, 0), 1)
    assert.deepEqual(await sibling, [[2]])
    assert.equal(engine.state, 'ready')
    assert.equal(worker.terminated, false)
  }
})

test('a caller that timed out while loading cannot enqueue its text after preparation', async t => {
  const worker = new WorkerFixture(false), sent = []
  worker.postMessage = ({id}) => {sent.push(id);worker.emit('message',{id,vectors:[[1]]})}
  const engine = new LocalEmbedding({ensureModel:async dir=>dir,workerFactory:()=>worker})
  t.after(()=>engine.dispose())
  const controller = new AbortController()
  const pending = engine.embed(['old'], 'query', {signal:controller.signal})
  controller.abort()
  await new Promise(resolve => setImmediate(resolve))
  worker.emit('message', {ready:true})
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(sent.length,0)
  assert.deepEqual(await engine.embed(['new']),[[1]])
})

test('background preparation never downloads, embeds text, or races a foreground request', async t => {
  for (const outcome of ['found', 'absent', 'cancel', 'foreground']) {
    let release, workers = 0, requests = 0
    const seen = []
    const pending = new Promise(resolve => { release = resolve })
    const engine = new LocalEmbedding({
      allowDownload: true, ensureModel: async (dir, options) => {
        seen.push(options.allowDownload)
        if (!options.allowDownload) {
          await pending
          if (outcome === 'absent') throw new Error('missing')
        }
        return dir
      },
      workerFactory: () => {
        workers++
        const worker = new WorkerFixture()
        worker.postMessage = m => { requests++; WorkerFixture.prototype.postMessage.call(worker,m) }
        return worker
      },
    })
    t.after(()=>engine.dispose())
    const first = engine.warmLocal()
    const second = engine.warmLocal()
    if (outcome === 'cancel') engine.cancel()
    if (outcome === 'foreground') assert.deepEqual(await engine.embed(['real']), [[1]])
    release()
    await Promise.all([first,second])
    assert.deepEqual(seen, outcome === 'foreground' ? [false,true] : [false])
    assert.equal(workers, ['cancel','absent'].includes(outcome) ? 0 : 1)
    assert.equal(requests, outcome === 'foreground' ? 1 : 0)
    if (outcome === 'absent') {
      assert.equal(engine.state, 'idle')
      assert.deepEqual(await engine.embed(['real']), [[1]])
      assert.deepEqual(seen,[false,true])
    }
  }
})

test('concurrent foreground lookups share one verified worker and survive local misses', async t => {
  for (const n of [1, 2, 8]) for (const missing of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'dsh-local-probe-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const workers = []
    const engine = new LocalEmbedding({ modelDir: root, allowDownload: false,
      workerFactory(_, flags) {
        assert.equal(flags.checkLocal, true)
        const worker = new WorkerFixture(false)
        workers.push(worker)
        return worker
      },
    })
    t.after(() => engine.dispose())
    const warm = engine.warmLocal()
    const all = Promise.allSettled(Array.from({ length: n }, () => engine.embed(['foreground'])))
    assert.equal(workers.length, 1)
    workers[0].emit('message', missing ? { missing: true } : { ready: true })
    await warm
    for (const result of await all) {
      if (missing) assert.match(result.reason?.message, /尚未下载/)
      else assert.deepEqual(result.value, [[1]])
    }
    assert.equal(workers.length, 1)
  }
})

test('an empty directory in the actual worker stays idle until an explicit request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-no-weights-'))
  const engine = new LocalEmbedding({ modelDir: root, allowDownload: false })
  t.after(() => { engine.dispose(); rmSync(root, { recursive: true, force: true }) })
  await engine.warmLocal()
  assert.equal(engine.state, 'idle')
  assert.equal(engine.error, null)
  await assert.rejects(engine.prepare(), /尚未下载/)
})

test('disposing a live probe rejects waiting calls and ignores late worker events', async () => {
  const worker = new WorkerFixture(false)
  const engine = new LocalEmbedding({ workerFactory: () => worker })
  const pending = Promise.allSettled([engine.warmLocal(), engine.prepare(), engine.embed(['queued'])])
  engine.dispose()
  worker.emit('message', { ready: true })
  worker.emit('message', { missing: true })
  for (const item of await pending) assert.equal(item.reason?.name, 'AbortError')
  assert.equal(worker.terminated, true)
  assert.equal(engine.state, 'idle')
})
