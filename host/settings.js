/**
 * User-editable settings persisted next to the memory authority.
 *
 * The panel writes `settings.json`; activation merges it over the bundle row
 * config, so a change survives restarts without editing the profile. Only the
 * fields the panel exposes are accepted; values are clamped here once.
 *
 * @module dsh-memory/host/settings
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isValidProjectKey } from './paths.js'
import { atomicWritePrivate, withFileLock } from './persistence.js'

export const SETTINGS_FILE = 'settings.json'

// One mapping for on-disk keys, panel validation and nested host settings.
export const SETTING_FIELDS = Object.freeze({
  captureEnabled: ['capture', 'enabled', 'boolean'],
  captureAutoRetry: ['capture', 'autoRetry', 'boolean'],
  injectEnabled: ['inject', 'enabled', 'boolean'],
  injectMaxTokens: ['inject', 'maxTokens', 'number', { min: 100, max: 8000, fallback: 600 }],
  injectOpeningProjectKey: ['inject', 'openingProjectKey', 'project'],
  retentionEpisodeDays: ['retention', 'episodeDays', 'number', { min: 0, max: 36_500, fallback: 90 }],
  maintenanceEnabled: ['maintenance', 'enabled', 'boolean'],
  obsidianAutoSync: ['obsidian', 'autoSync', 'boolean'],
  obsidianVaultPath: ['obsidian', 'vaultPath', 'string', { max: 1024 }],
  obsidianFolder: ['obsidian', 'folder', 'string', { max: 64 }],
})

function clampInteger(value, fallback, { min, max }) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/** Keep only known, well-typed fields. */
export function sanitizeSettings(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const [field, [, , type, limits]] of Object.entries(SETTING_FIELDS)) {
    const value = input[field]
    if (type === 'project') {
      if (value === null || isValidProjectKey(value)) out[field] = value
    } else if (typeof value === type) {
      if (type === 'number') out[field] = clampInteger(value, limits.fallback, limits)
      else if (field === 'obsidianVaultPath') out[field] = value.trim()
      else if (field !== 'obsidianFolder') out[field] = value
      else if (value.trim()) out[field] = value.trim().slice(0, limits.max)
    }
  }
  return out
}

/** Only a missing file means no overrides; unreadable policy must fail closed. */
export function readSettings(root) {
  let text
  try {
    text = readFileSync(join(root, SETTINGS_FILE), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw Object.assign(new Error('记忆设置无法读取，已停止自动处理。请检查文件权限后重试。'), { code: 'settings-unreadable', cause: error })
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings must be an object')
    const sanitized = sanitizeSettings(parsed)
    for (const key of Object.keys(SETTING_FIELDS)) {
      if (Object.hasOwn(parsed, key) && !Object.hasOwn(sanitized, key)) throw new Error('invalid setting type')
    }
    return sanitized
  } catch (error) {
    throw Object.assign(new Error('记忆设置已损坏，已停止自动处理。请在设置页重新保存；原文件会保留。'), { code: 'settings-invalid', cause: error })
  }
}

/** Merge a validated patch into the file and return the full settings object. */
export function writeSettings(root, patch, expected = null, validate = null) {
  return withFileLock(join(root, '.settings.lock'), () => {
    const current = readSettings(root)
    const changes = patch !== null && typeof patch === 'object' ? patch : {}
    const conflicts = []
    if (expected !== null && typeof expected === 'object') {
      for (const [field, value] of Object.entries(expected)) {
        if (!Object.hasOwn(current, field)) continue
        const matches = (left, right) => field === 'obsidianVaultPath'
          ? (left ?? '') === (right ?? '')
          : Object.is(left, right)
        if (!matches(current[field], value) && !matches(current[field], changes[field])) {
          conflicts.push({ field, current: current[field] })
        }
      }
    }
    if (conflicts.length > 0) return { settingsConflict: true, conflicts, current }
    const merged = sanitizeSettings({ ...current, ...changes })
    validate?.({ current, merged })
    atomicWritePrivate(join(root, SETTINGS_FILE), `${JSON.stringify(merged, null, 2)}\n`)
    return merged
  })
}

/** An explicit full policy save repairs invalid JSON and preserves its bytes. */
export function repairSettings(root, patch, validate = null) {
  for (const key of ['captureEnabled', 'injectEnabled', 'maintenanceEnabled', 'obsidianAutoSync']) {
    if (typeof patch?.[key] !== 'boolean') throw new Error('请检查并保存全部自动处理开关，再恢复记忆设置。')
  }
  return withFileLock(join(root, '.settings.lock'), () => {
    let current = {}
    try { current = readSettings(root) }
    catch (error) {
      if (error?.code !== 'settings-invalid') throw error
      atomicWritePrivate(join(root, `settings.invalid-${randomUUID()}.json`), readFileSync(join(root, SETTINGS_FILE)))
    }
    const merged = sanitizeSettings({ ...current, ...patch })
    validate?.({ current, merged })
    atomicWritePrivate(join(root, SETTINGS_FILE), `${JSON.stringify(merged, null, 2)}\n`)
    return merged
  })
}

/** Translate settings into a config patch that `resolveConfig` understands. */
export function settingsToConfig(settings) {
  const value = settings !== null && typeof settings === 'object' ? settings : {}
  const out = {}
  for (const [field, [group, name, type]] of Object.entries(SETTING_FIELDS)) {
    if (type === 'project' ? !Object.hasOwn(value, field) : typeof value[field] !== type) continue
    const section = out[group] ??= {}
    section[name] = field === 'obsidianVaultPath' && value[field] === '' ? null : value[field]
  }
  return out
}

/** Recursively merge two plain config objects; later values win. */
export function mergeConfigObjects(base, override) {
  const left = base !== null && typeof base === 'object' ? base : {}
  const right = override !== null && typeof override === 'object' ? override : {}
  const out = { ...left }
  for (const [key, value] of Object.entries(right)) {
    const previous = out[key]
    out[key] = value !== null && typeof value === 'object' && !Array.isArray(value) && previous !== null && typeof previous === 'object'
      ? mergeConfigObjects(previous, value)
      : value
  }
  return out
}
