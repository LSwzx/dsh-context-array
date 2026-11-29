/**
 * Read-only export for memory and persona.
 *
 * Exports are backups, not an editing surface: re-importing a memory export only
 * creates queue proposals for the memory manager (see src/importer.js), it never writes
 * the store directly. Persona is the one exception the user explicitly allows humans to
 * edit, and even there the panel previews before writing.
 */

import { getPersonaProfile, getSessionPersonaProfile } from './db.js'
import { listMemories, listSpacesDetailed } from './spaces.js'

export const EXPORT_VERSION = 1

/** Timestamp used in filenames: stable and sortable. */
export function exportStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
}

/**
 * Export memories of one space (or all spaces) as Markdown.
 *
 * @param {any} db
 * @param {{ spaceId?: string, includeSuperseded?: boolean, limit?: number }} options
 */
export function exportMemoriesMarkdown(db, options = {}) {
  const { spaceId = null, includeSuperseded = false, limit = 5000 } = options
  const spaces = listSpacesDetailed(db)
  const selected = spaceId ? spaces.filter((space) => space.id === spaceId) : spaces
  const lines = [
    '# 通联 · 记忆导出',
    '',
    `- 导出时间：${new Date().toISOString()}`,
    `- 范围：${spaceId ? spaceId : '全部空间'}`,
    `- 含旧版本：${includeSuperseded ? '是' : '否'}`,
    '',
    '> 这是只读备份。导回时不会直接写库：只会进入候选队列，由记忆管理员审核归档。',
    '',
  ]
  let count = 0
  for (const space of selected) {
    lines.push(`## 空间：${space.name}（${space.id}）`, '')
    const rows = listMemories(db, {
      spaceId: space.id,
      limit,
      includeSuperseded,
    })
    const groups = new Map()
    for (const row of rows) {
      const list = groups.get(row.dimension) ?? []
      list.push(row)
      groups.set(row.dimension, list)
      count += 1
    }
    for (const dimension of ['working', 'recent', 'fact', 'reflection', 'personality']) {
      const list = groups.get(dimension)
      if (!list || list.length === 0) continue
      lines.push(`### ${dimension}`, '')
      for (const row of list) {
        const suffix = row.superseded_by ? `（已取代 → ${row.superseded_by}）` : ''
        lines.push(`- [${row.id}] ${row.timestamp} ${String(row.content).replace(/\n/g, ' ')}${suffix}`)
      }
      lines.push('')
    }
  }
  return {
    filename: `tonglian-memories-${exportStamp()}.md`,
    content: lines.join('\n'),
    count,
    format: 'markdown',
  }
}

/**
 * Export memories as JSON (machine readable, keeps ids and provenance fields).
 *
 * @param {any} db
 * @param {{ spaceId?: string, includeSuperseded?: boolean, limit?: number }} options
 */
export function exportMemoriesJson(db, options = {}) {
  const { spaceId = null, includeSuperseded = false, limit = 5000 } = options
  const spaceIds = spaceId ? [spaceId] : listSpacesDetailed(db).map((space) => space.id)
  const memories = []
  for (const id of spaceIds) {
    for (const row of listMemories(db, { spaceId: id, limit, includeSuperseded })) {
      memories.push({
        id: row.id,
        spaceId: row.space_id,
        dimension: row.dimension,
        content: row.content,
        timestamp: row.timestamp,
        supersededBy: row.superseded_by ?? null,
      })
    }
  }
  return {
    filename: `tonglian-memories-${exportStamp()}.json`,
    content: JSON.stringify({ version: EXPORT_VERSION, exportedAt: new Date().toISOString(), memories }, null, 2),
    count: memories.length,
    format: 'json',
  }
}

/**
 * Export persona: global default plus, when a session is given, that session's row.
 *
 * @param {any} db
 * @param {{ sessionId?: string }} options
 */
export function exportPersonaJson(db, options = {}) {
  const { sessionId = null } = options
  const global = getPersonaProfile(db)
  const session = sessionId ? getSessionPersonaProfile(db, sessionId) : null
  return {
    filename: `tonglian-persona-${exportStamp()}.json`,
    content: JSON.stringify(
      {
        version: EXPORT_VERSION,
        exportedAt: new Date().toISOString(),
        global: { text: global.text, updatedBy: global.updatedBy, updatedAt: global.updatedAt },
        session: session
          ? { sessionId, text: session.text, updatedBy: session.updatedBy, updatedAt: session.updatedAt }
          : null,
      },
      null,
      2,
    ),
    format: 'json',
  }
}

/** Persona as Markdown, for reading and for feeding into personaFile. */
export function exportPersonaMarkdown(db, options = {}) {
  const { sessionId = null } = options
  const global = getPersonaProfile(db)
  const session = sessionId ? getSessionPersonaProfile(db, sessionId) : null
  const lines = [
    '# 通联 · 人格导出',
    '',
    `- 导出时间：${new Date().toISOString()}`,
    `- 全局默认：${global.text.trim() === '' ? '（空）' : '已设置'}`,
    sessionId ? `- 指定对话：${sessionId}（${session && session.text.trim() !== '' ? '已设置' : '无单独设定'}）` : '',
    '',
    '## 全局默认人格',
    '',
    global.text.trim() === '' ? '（空）' : global.text,
    '',
  ]
  if (sessionId) {
    lines.push('## 该对话人格', '', session && session.text.trim() !== '' ? session.text : '（无，使用全局默认）', '')
  }
  return {
    filename: `tonglian-persona-${exportStamp()}.md`,
    content: lines.filter((line) => line !== '').join('\n'),
    format: 'markdown',
  }
}

/**
 * One-click bundle: memories (all spaces) + persona, always JSON.
 *
 * @param {any} db
 * @param {{ sessionId?: string }} options
 */
export function exportBundle(db, options = {}) {
  const memories = JSON.parse(exportMemoriesJson(db, {}).content)
  const persona = JSON.parse(exportPersonaJson(db, options).content)
  return {
    filename: `tonglian-backup-${exportStamp()}.json`,
    content: JSON.stringify(
      {
        version: EXPORT_VERSION,
        exportedAt: new Date().toISOString(),
        note: '只读备份；记忆导回只会进入候选队列，由记忆管理员审核后归档。',
        memories,
        persona,
      },
      null,
      2,
    ),
    format: 'json',
    count: memories.memories.length,
  }
}
