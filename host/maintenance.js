/**
 * Self-maintenance: the memory system tidies itself on a schedule.
 *
 * Runs without user action: archives stale low-confidence episodes according to
 * the retention policy, writes a daily backup, prunes old backups, and records
 * what it did in `maintenance.json`. Everything is deterministic and local; the
 * panel can display the last run and the user can turn it off via config.
 *
 * @module dsh-memory/host/maintenance
 */

import { readdirSync, readFileSync, lstatSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { hotRecord, isPinned } from './cache-records.js'
import { checkMaintenance } from './idle-maintenance.js'
import { join } from 'node:path'
import { hasBackupCheckpoint, readBackupManifest, verifyBackup } from './backup.js'
import { atomicWritePrivate } from './persistence.js'

const DAY_MS = 86_400_000
const BACKUP_PATTERN = /^memories-.*\.(?:json|backup)$/u

function listBackups(root) {
  const dir = join(root, 'backups')
  let names
  try { names = readdirSync(dir) } catch { return [] }
  const entries = []
  for (const name of names) {
    if (!BACKUP_PATTERN.test(name)) continue
    const path = join(dir, name)
    try {
      const stat = lstatSync(path)
      if (!stat.isSymbolicLink()) entries.push({ path, time: stat.mtimeMs, directory: stat.isDirectory() })
    } catch {
      // The file may have been moved or removed.
    }
  }
  return entries.sort((a, b) => b.time - a.time)
}

async function* verifiedBackupsByFormat(entries, shouldContinue) {
  const found = new Set()
  for (const { path, directory } of entries) {
    checkMaintenance(shouldContinue)
    if (!directory || !path.endsWith('.backup')) continue
    try {
      const version = readBackupManifest(path).version
      const compatible = version !== 4
      if (found.has(compatible)) continue
      const manifest = await verifyBackup(path, shouldContinue)
      if (manifest.version !== version) continue
      found.add(compatible)
      yield { path, time: manifest.createdAt, compatible }
      if (found.size === 2) return
    } catch (error) {
      if (error?.code === 'maintenance-paused') throw error
      // A damaged or unreadable snapshot cannot establish recovery coverage.
    }
  }
}

/** Keep protected recovery points, then fill the remaining slots by recency. */
function obsoleteBackups(root, keep, preserve) {
  const entries = listBackups(root)
  const retained = new Set(preserve.filter(Boolean))
  for (const entry of entries) {
    if (retained.size >= keep) break
    retained.add(entry.path)
  }
  return entries.filter(entry => !retained.has(entry.path))
}

/**
 * Run one maintenance pass.
 * @param {{ store: object, config: object, now?: number, logger?: object }} options
 */
export async function runMaintenance(options) {
  const { store } = options
  const config = options.config ?? {}
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const summary = {
    at: now,
    archived: 0,
    backedUp: null,
    pruned: 0,
    skipped: false,
    backupError: null,
  }
  if (config?.maintenance?.enabled === false) {
    summary.skipped = true
    writeSummary(store.root, summary)
    return summary
  }

  const { shouldContinue } = options
  checkMaintenance(shouldContinue)
  let scanned = 0, batchStart = performance.now()
  const episodeDays = config?.retention?.episodeDays ?? 90
  if (episodeDays > 0) {
    const scopes = [{ scope: 'global', projectKey: null }]
    for (const projectKey of store.listProjects()) scopes.push({ scope: 'project', projectKey })
    const eligible = record => {
      const row = hotRecord(record)
      return row.kind === 'episode' && row.status === 'active' && (row.confidence ?? 0.5) < 0.75 &&
        now - (row.updatedAt ?? row.observedAt ?? now) > episodeDays * DAY_MS && !isPinned(record)
    }
    for (const scope of scopes) {
      const pending = new Map()
      const current = record => pending.get(record.id) === record.revision && eligible(record)
      const commit = () => {
        if (!pending.size) return
        checkMaintenance(shouldContinue)
        if (pending.size === 1 || typeof store.updateBatch !== 'function') {
          for (const [id, expectedRevision] of pending) {
            if (store.update(id, { status:'archived' }, [scope], { expectedRevision, guard:current })) summary.archived++
          }
        } else {
          const batch = store.updateBatch([...pending.keys()], scope.scope, scope.projectKey,
            () => ({ status:'archived' }), { guard:current })
          if (batch.revocationError) throw batch.revocationError
          summary.archived += batch.records.length
        }
        pending.clear()
      }
      for (const record of store.recordsInScope(scope.scope, scope.projectKey)) {
        if (++scanned % 32 === 0 || performance.now() - batchStart >= 12) {
          await yieldToHost()
          checkMaintenance(shouldContinue)
          batchStart = performance.now()
        }
        if (!eligible(record)) continue
        pending.set(record.id, record.revision)
        if (pending.size >= 64) commit()
      }
      commit()
    }
  }

  const recoveryPoints = []
  for await (const backup of verifiedBackupsByFormat(listBackups(store.root), shouldContinue)) recoveryPoints.push(backup)
  const compatible = recoveryPoints.find(backup => backup.compatible)
  let newest = recoveryPoints[0]
  const pendingFormat = hasBackupCheckpoint(store.root) ? 'compatible'
    : hasBackupCheckpoint(store.root, 'fast') ? 'fast' : null
  if (pendingFormat !== null || !compatible || now < compatible.time || now - compatible.time > DAY_MS) {
    try {
      checkMaintenance(shouldContinue)
      const path = await store.backup(pendingFormat ?? 'compatible', shouldContinue)
      newest = { path, compatible: readBackupManifest(path).version !== 4 }
      summary.backedUp = path
    } catch (error) {
      if (error?.code === 'maintenance-paused') throw error
      summary.backupError = error?.code === 'backup-source-changed'
        ? { code: 'backup-source-changed', message: '记忆在备份期间有更新，稍后会复用已核验的文件继续备份。' }
        : { code: 'backup-failed', message: '完整备份未完成，已有备份保留。请稍后重试或检查磁盘与文件权限。' }
    }
  }
  checkMaintenance(shouldContinue)
  if (!summary.backupError) {
    const keep = config?.maintenance?.backupKeep ?? 7
    const fallback = keep > 1 && newest && recoveryPoints.find(backup => backup.compatible !== newest.compatible)
    for (const entry of obsoleteBackups(store.root, keep, [newest?.path, fallback?.path])) {
      checkMaintenance(shouldContinue)
      try {
        await rm(entry.path, { recursive: entry.directory })
        summary.pruned++
      } catch { /* Keep unreadable snapshots for the next pass. */ }
    }
  }
  await options.maintainSources?.(shouldContinue)
  checkMaintenance(shouldContinue)
  writeSummary(store.root, summary)
  options.logger?.info?.(`[dsh-memory] maintenance: archived=${summary.archived} backup=${summary.backedUp === null ? 'skip' : 'ok'} pruned=${summary.pruned}`)
  return summary
}

/** Persist the last maintenance summary for the panel/debug output. */
function writeSummary(root, summary) {
  try {
    atomicWritePrivate(join(root, 'maintenance.json'), `${JSON.stringify(summary, null, 2)}\n`)
  } catch {
    // Maintenance is advisory; never fail activation over its report.
  }
}

/** Read the last maintenance summary, or null. */
export function readMaintenance(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'maintenance.json'), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}
