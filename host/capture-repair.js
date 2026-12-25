import { modelInfoFor } from './context-budget.js'

// No attempt ceiling. Cooldown belongs to this leaf, survives restarts and
// cannot turn a large backlog into a burst of requests at plugin activation.
export function repairDelay(tries) {
  return Math.min(3_600_000, 15_000 * 2 ** Math.min(8, Math.max(0, tries)))
}

export const modelUnavailable = task => ['UNKNOWN_MODEL','UNKNOWN_PROVIDER'].includes(task.resultFailureCode) ||
  task.resultHttpStatus === 404

export function repairPlan(task, capture) {
  if (!capture.enabled || !capture.automatic || task.revokedOnRestore || task.continuationTaskIds?.length ||
      !task.segment?.entries?.length || !['failed','unknown','partial'].includes(task.status)) return null
  // A failed write or missing local source never authorizes a fresh request.
  const local = task.status === 'failed' && task.callState === 'completed' && typeof task.resultText === 'string' &&
    (!task.resultParseFailed || task.replayUnavailableSourceId) && !['error','aborted'].includes(task.resultFinishKind)
  if (!local) {
    if (!capture.autoRetry || task.singleRequest || task.localRepair || task.localWriteFailed ||
        task.replayUnavailableSourceId || task.callState === 'requested') return null
    const retryable = task.status === 'unknown' && task.callState === 'unknown' ||
      task.status === 'failed' && (task.resultParseFailed || task.repairLeaf || task.routeMissing || task.sourceMissing ||
        task.callState === 'completed' && !task.resultText && task.resultFinishKind === 'tool-calls') ||
      task.status === 'partial' && task.callState === 'completed'
    if (!retryable) return null
  }
  const anchor = Math.max(task.lastCallAt || 0, task.completedAt || 0, task.repairCheckedAt || 0, task.failedAt || 0) || task.updatedAt || task.createdAt
  if (!Number.isFinite(anchor)) return null
  return {local:!!local, at:anchor+repairDelay(task.repairTries || 0)}
}

// The same provider may have been reconfigured since the task was queued.
// Never enumerate other providers or send source text to probe a model.
export async function repairRoute(task, extraction, current, llm, signal) {
  const original = task.route
  const pinned = extraction.provider && extraction.model ? extraction : null
  const candidates = pinned ? [pinned] : modelUnavailable(task) || task.routeMissing ? [current,original] : [original,current]
  const seen = new Set()
  for (const candidate of candidates) {
    if (signal.aborted || !candidate?.provider || !candidate.model ||
        (original?.provider && candidate.provider !== original.provider) || seen.has(candidate.model)) continue
    seen.add(candidate.model)
    const {provider, model} = candidate
    const info = await modelInfoFor(llm,{provider,model},signal)
    if (info?.provider === provider && info.id === model) return {provider,model}
    // Older hosts cannot resolve exact metadata. Stay on the original route
    // only for non-routing failures. Never guess a replacement in that case.
    if (!llm?.resolveModelInfo && candidate === original && !modelUnavailable(task) && !task.routeMissing) return {provider,model}
  }
}
