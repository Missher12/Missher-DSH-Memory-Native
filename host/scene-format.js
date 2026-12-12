/**
 * JavaScript adaptation of TencentDB-Agent-Memory v2.0.3's Scene Block format.
 * The format stays a projection over DSH JSONL records; DSH remains authority.
 * Source: MemoryCore/src/core/scene/scene-format.ts
 */

const META_START = '-----META-START-----'
const META_END = '-----META-END-----'

export function formatSceneBlock(meta, content) {
  return `${formatMeta(meta)}\n\n${content}`
}

function formatMeta(meta) {
  return [META_START, `created: ${meta.created}`, `updated: ${meta.updated}`,
    `summary: ${meta.summary}`, `heat: ${meta.heat}`, META_END].join('\n')
}
