/**
 * Import processing with guard rails.
 *
 * Memory imports never write the store. They are parsed, validated, de-duplicated and
 * then enqueued as ordinary `memory_queue` proposals; the central memory manager still
 * has to claim and archive them. Persona is the only human-editable text, and even it
 * goes through an explicit preview before writing.
 *
 * Guard rails:
 *   - hard size limits (2 MB body, 1000 entries, 4000 chars per entry)
 *   - preview is pure: it reports counts, duplicates, invalid lines and samples
 *   - commit requires `confirm: true` and re-validates everything
 *   - duplicates are skipped (against active memories and pending proposals)
 *   - secret-looking content is refused instead of being queued
 *   - no delete, no overwrite, no supersede during import
 */

import crypto from 'node:crypto'

import { DIMENSIONS } from './db-memories.js'
import { enqueueProposal } from './queue.js'
import { getPersonaProfile, getSessionPersonaProfile, setPersonaProfile, setSessionPersonaProfile } from './db.js'
import { listMemories } from './spaces.js'

export const IMPORT_LIMITS = Object.freeze({
  maxBytes: 2 * 1024 * 1024,
  maxEntries: 1000,
  maxEntryChars: 4000,
})

const SECRET_PATTERNS = [
  /(?:api[-_ ]?key|secret|token|password|passwd)\s*[:=]\s*\S{8,}/i,
  /sk-[A-Za-z0-9]{16,}/,
  /\b\d{17}[\dXx]\b/,
  /\b\d{16,19}\b/,
]

const normalize = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

/** @param {string} dimension */
function isValidDimension(dimension) {
  return DIMENSIONS.includes(dimension)
}

/** @param {string} text */
function looksSecret(text) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text))
}

/** @param {{ spaceId: string, content: string }} entry */
function isAcceptedShape(entry) {
  return entry && typeof entry.content === 'string'
}

/**
 * Parse a memory import payload.
 *
 * JSON: `{ memories: [...] }` or `[...]` with `{ content, dimension?, spaceId? }`.
 * Markdown: optional `### dimension` headers plus `- ...` lines; ids/timestamps from
 * this plugin's own export are stripped, so an export can round-trip through preview.
 *
 * @param {string} content
 * @param {'json'|'markdown'} format
 * @param {string} defaultSpaceId
 */
export function parseMemories(content, format, defaultSpaceId) {
  const entries = []
  const errors = []
  if (format === 'json') {
    let payload
    try {
      payload = JSON.parse(content)
    } catch (error) {
      return { entries, errors: [{ line: 0, reason: 'INVALID_JSON', detail: String(error.message) }] }
    }
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.memories) ? payload.memories : null
    if (list === null) return { entries, errors: [{ line: 0, reason: 'MISSING_MEMORIES' }] }
    list.forEach((row, index) => {
      if (!isAcceptedShape(row)) {
        errors.push({ line: index + 1, reason: 'INVALID_ENTRY' })
        return
      }
      entries.push({
        content: String(row.content),
        dimension: isValidDimension(row.dimension) ? row.dimension : 'fact',
        spaceId: typeof row.spaceId === 'string' && row.spaceId !== '' ? row.spaceId : defaultSpaceId,
        sourceLine: index + 1,
      })
    })
    return { entries, errors }
  }

  let dimension = 'fact'
  let inMemorySection = false
  let sawSpaceHeader = false
  const lines = content.split('\n')
  lines.forEach((raw, index) => {
    const line = raw.trim()
    if (line === '') return
    if (line.startsWith('## ')) {
      // Space headers switch to the strict sectioned form; bullets outside a
      // dimension header are metadata ("导出时间", "含旧版本"), not memories.
      sawSpaceHeader = true
      inMemorySection = false
      return
    }
    const header = line.match(/^#{2,4}\s*(working|recent|fact|reflection|personality)\b/i)
    if (header) {
      dimension = header[1].toLowerCase()
      inMemorySection = true
      return
    }
    if (!line.startsWith('- ') && !line.startsWith('* ')) return
    if (sawSpaceHeader && !inMemorySection) return
    let body = line.slice(2).trim()
    if (/^(导出时间|范围|含旧版本|这是只读备份)/.test(body)) return
    // Strip this plugin's export prefix: "- [id] timestamp content".
    const exported = body.match(/^\[[^\]]*\]\s*(?:\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}\s*)?(.*)$/)
    if (exported) body = exported[1].trim()
    if (body === '') return
    entries.push({ content: body, dimension, spaceId: defaultSpaceId, sourceLine: index + 1 })
  })
  return { entries, errors }
}

/**
 * Build a preview without writing anything.
 *
 * @param {any} db
 * @param {{ content: string, format: string, spaceId: string }} input
 */
export function previewMemories(db, { content, format = 'markdown', spaceId }) {
  const payload = String(content ?? '')
  if (Buffer.byteLength(payload, 'utf8') > IMPORT_LIMITS.maxBytes) {
    return { ok: false, error: 'FILE_TOO_LARGE', limitBytes: IMPORT_LIMITS.maxBytes }
  }
  const parsed = parseMemories(payload, format === 'json' ? 'json' : 'markdown', spaceId)
  const active = listMemories(db, { spaceId, limit: 5000, includeSuperseded: false })
  const activeSet = new Set(active.map((row) => normalize(row.content)))
  const pending = new Set(
    db
      .prepare("SELECT raw_content FROM memory_queue WHERE status IN ('pending', 'processing')")
      .all()
      .map((row) => normalize(row.raw_content)),
  )
  const seen = new Set()
  const accepted = []
  const duplicates = []
  const invalid = []
  const warnings = []
  const dimensionCounts = {}

  for (const entry of parsed.entries) {
    const text = entry.content.trim()
    if (text.length === 0) {
      invalid.push({ line: entry.sourceLine, reason: 'EMPTY' })
      continue
    }
    if (text.length > IMPORT_LIMITS.maxEntryChars) {
      invalid.push({ line: entry.sourceLine, reason: 'TOO_LONG', limit: IMPORT_LIMITS.maxEntryChars })
      continue
    }
    if (looksSecret(text)) {
      invalid.push({ line: entry.sourceLine, reason: 'SECRET_LIKE' })
      continue
    }
    const key = normalize(text)
    if (seen.has(key) || activeSet.has(key) || pending.has(key)) {
      duplicates.push({ line: entry.sourceLine, content: text.slice(0, 80) })
      continue
    }
    seen.add(key)
    accepted.push({
      content: text,
      dimension: entry.dimension,
      spaceId: entry.spaceId || spaceId,
      line: entry.sourceLine,
    })
    dimensionCounts[entry.dimension] = (dimensionCounts[entry.dimension] ?? 0) + 1
  }

  const entries = accepted.length + duplicates.length + invalid.length + parsed.errors.length
  if (entries > IMPORT_LIMITS.maxEntries) {
    return { ok: false, error: 'TOO_MANY_ENTRIES', entries, limit: IMPORT_LIMITS.maxEntries }
  }
  if (accepted.length === 0) warnings.push('没有可导入的新条目')
  return {
    ok: true,
    kind: 'memories',
    targetSpaceId: spaceId,
    format: format === 'json' ? 'json' : 'markdown',
    total: entries,
    accepted: accepted.length,
    duplicates: duplicates.length,
    invalid: invalid.length + parsed.errors.length,
    dimensionCounts,
    samples: accepted.slice(0, 5).map((entry) => ({ dimension: entry.dimension, content: entry.content.slice(0, 120) })),
    problems: [...invalid, ...parsed.errors].slice(0, 20),
    duplicateSamples: duplicates.slice(0, 5),
    warnings,
    notice: '导入不会直接写入记忆库：只会进入候选队列，等待记忆管理员审核归档。',
  }
}

/**
 * Commit a memory import: enqueue accepted entries as proposals.
 *
 * @param {any} db
 * @param {{ content: string, format: string, spaceId: string, confirm?: boolean, now?: Date }} input
 */
export function commitMemories(db, { content, format, spaceId, confirm = false, now = new Date() }) {
  if (confirm !== true) return { ok: false, error: 'CONFIRM_REQUIRED' }
  const preview = previewMemories(db, { content, format, spaceId })
  if (!preview.ok) return preview
  const parsed = parseMemories(String(content ?? ''), format === 'json' ? 'json' : 'markdown', spaceId)
  const accepted = []
  const active = new Set(
    listMemories(db, { spaceId, limit: 5000, includeSuperseded: false }).map((row) => normalize(row.content)),
  )
  const pending = new Set(
    db
      .prepare("SELECT raw_content FROM memory_queue WHERE status IN ('pending', 'processing')")
      .all()
      .map((row) => normalize(row.raw_content)),
  )
  const seen = new Set()
  for (const entry of parsed.entries) {
    const text = entry.content.trim()
    if (text === '' || text.length > IMPORT_LIMITS.maxEntryChars || looksSecret(text)) continue
    const key = normalize(text)
    if (seen.has(key) || active.has(key) || pending.has(key)) continue
    seen.add(key)
    accepted.push(text)
  }
  const batchId = crypto.randomUUID()
  let queued = 0
  let deduped = 0
  for (const text of accepted) {
    const result = enqueueProposal(db, {
      sourceSessionId: `ui-import:${batchId}`,
      rawContent: text,
      now,
    })
    if (result.deduped) deduped += 1
    else queued += 1
  }
  return {
    ok: true,
    kind: 'memories',
    batchId,
    queued,
    deduped,
    duplicates: preview.duplicates,
    invalid: preview.invalid,
    notice: '已加入候选队列；请切到管理员会话处理，不会直接写库。',
  }
}

/**
 * Persona import preview (the only human-editable text).
 *
 * @param {any} db
 * @param {{ content: string, sessionId?: string, mode?: 'replace'|'append' }} input
 */
export function previewPersona(db, { content, sessionId = '', mode = 'replace' }) {
  const text = String(content ?? '').trim()
  if (Buffer.byteLength(text, 'utf8') > IMPORT_LIMITS.maxBytes) {
    return { ok: false, error: 'FILE_TOO_LARGE', limitBytes: IMPORT_LIMITS.maxBytes }
  }
  if (text === '') return { ok: false, error: 'EMPTY_PERSONA' }
  if (text.length > IMPORT_LIMITS.maxEntryChars) {
    return { ok: false, error: 'PERSONA_TOO_LONG', limit: IMPORT_LIMITS.maxEntryChars }
  }
  const current = sessionId
    ? (getSessionPersonaProfile(db, sessionId)?.text ?? '')
    : getPersonaProfile(db).text
  const next = mode === 'append' && current.trim() !== '' ? `${current.trim()}\n${text}` : text
  return {
    ok: true,
    kind: 'persona',
    sessionId: sessionId === '' ? null : sessionId,
    mode: mode === 'append' ? 'append' : 'replace',
    currentLength: current.length,
    nextLength: next.length,
    willOverwrite: mode !== 'append' && current.trim() !== '',
    sample: next.slice(0, 200),
    notice: '人格是唯一允许人类直接修改的内容；保存前会覆盖当前文本，请确认预览。',
  }
}

/**
 * Commit a persona import.
 *
 * @param {any} db
 * @param {{ content: string, sessionId?: string, mode?: string, confirm?: boolean }} input
 */
export function commitPersona(db, { content, sessionId = '', mode = 'replace', confirm = false }) {
  if (confirm !== true) return { ok: false, error: 'CONFIRM_REQUIRED' }
  const preview = previewPersona(db, { content, sessionId, mode })
  if (!preview.ok) return preview
  const text = String(content ?? '').trim()
  const current = sessionId
    ? (getSessionPersonaProfile(db, sessionId)?.text ?? '')
    : getPersonaProfile(db).text
  const next = mode === 'append' && current.trim() !== '' ? `${current.trim()}\n${text}` : text
  const profile = sessionId
    ? setSessionPersonaProfile(db, { sessionId, text: next, updatedBy: 'human' })
    : setPersonaProfile(db, { text: next, updatedBy: 'human' })
  return {
    ok: true,
    kind: 'persona',
    sessionId: sessionId === '' ? null : sessionId,
    profile,
    notice: '人格已保存，从下一轮提示词生效。',
  }
}
