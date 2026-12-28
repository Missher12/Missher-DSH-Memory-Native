// Only the DSH transport receives a prompt. Credentials and unrelated session
// configuration never enter the native process or its durable request log.
export function selection(route) {
  const provider = route?.provider
  const model = route?.model
  if (![provider, model].every(v => typeof v === 'string' && v.trim() && !v.includes('\0'))) return
  return { provider, model }
}

export async function dispatch(llm, job, signal, authorized = [], idleMs = 180_000) {
  const route = selection(job)
  if (!route || typeof llm?.stream !== 'function' || signal?.aborted ||
      !authorized.some(v => v?.provider === route.provider && v?.model === route.model)) {
    return { id: job.id, error: 'NO_AUTHORIZATION', notSent: true }
  }
  return readResponse(request => llm.stream(request), job, signal, idleMs)
}

export function reviewLocal(stream, job, signal) {
  return readResponse(stream, job, signal, 180_000)
}

const terminal = new Set(['stop', 'max-tokens', 'length', 'tool-calls'])
const diagnostic = v => typeof v === 'string' && /^[A-Za-z0-9_.-]{1,96}$/.test(v) ? v : undefined
function failure(id, info, usage) {
  const code = diagnostic(info?.code) ?? 'TRANSPORT'
  const status = Number(info?.status ?? info?.statusCode ?? info?.httpStatus)
  return { id, error: code, ...(Number.isInteger(status) && status >= 100 && status < 600 ? { status } : {}), usage }
}

async function readResponse(stream, job, parent, idleMs) {
  const { id, provider, model, prompt, reasoningEffort } = job
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal
  let text = '', usage, finish, iterator, timer, problem
  // Watch silence, not total output. Bound even adapters that ignore AbortSignal.
  const aborted = {}
  // Resolve only the currently outstanding read. Racing a single pending
  // promise for an entire long answer would retain every earlier reaction.
  let wake
  const interrupt = () => wake?.(aborted)
  signal.addEventListener('abort', interrupt, { once: true })
  try {
    signal.throwIfAborted()
    const response = stream({
      provider, model, signal,
      ...(typeof reasoningEffort === 'string' && reasoningEffort ? { reasoningEffort } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    })
    iterator = response[Symbol.asyncIterator]?.() ?? response[Symbol.iterator]?.()
    if (!iterator) throw Error('invalid stream')
    while (!signal.aborted) {
      timer = setTimeout(() => controller.abort(), idleMs)
      const stopped = new Promise(resolve => { wake = resolve })
      const next = await Promise.race([iterator.next(), stopped])
      wake = undefined
      clearTimeout(timer)
      if (next === aborted || next.done) break
      const c = next.value
      if (!terminal.has(finish?.kind)) {
        if (c.type === 'text-delta' && typeof c.text === 'string') text += c.text
        if (c.type === 'finish') finish = c.reason
      }
      if (c.usage !== undefined || c.type === 'usage') {
        const raw = c.usage ?? c
        usage = Object.fromEntries(Object.entries(raw).filter(([k, v]) =>
          /^(inputTokens|outputTokens|totalTokens|cachedInputTokens|cacheReadTokens|cacheWriteTokens|reasoningTokens)$/.test(k)
          && Number.isSafeInteger(v) && v >= 0))
      }
    }
  } catch (error) {
    problem = error?.failure ?? error
  } finally {
    clearTimeout(timer)
    wake = undefined
    signal.removeEventListener('abort', interrupt)
    if (signal.aborted || problem) {
      try { void Promise.resolve(iterator?.return?.()).catch(() => {}) } catch {}
    }
  }
  if (finish?.kind === 'stop') return { id, text, usage }
  if (finish?.kind === 'max-tokens' || finish?.kind === 'length') return { id, text, usage, truncated: true }
  return failure(id, finish?.failure ?? problem, usage)
}
