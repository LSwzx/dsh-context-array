/**
 * Export / import guard rails: exports are read-only, memory imports only enqueue
 * proposals, persona imports preview before writing.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { resolveConfig } from '../src/config.js'
import { ensureDefaultSpace, openStore, setPersonaProfile } from '../src/db.js'
import { insertMemory } from '../src/db-memories.js'
import { createSpace } from '../src/spaces.js'
import {
  exportBundle,
  exportMemoriesJson,
  exportMemoriesMarkdown,
  exportPersonaJson,
  exportPersonaMarkdown,
} from '../src/export.js'
import {
  commitMemories,
  commitPersona,
  parseMemories,
  previewMemories,
  previewPersona,
} from '../src/importer.js'

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-array-export-'))
  const config = resolveConfig({ dataDir })
  const opened = openStore(config)
  ensureDefaultSpace(opened.db, config)
  t.after(() => {
    opened.close()
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  return { db: opened.db, spaceId: config.spaceId }
}

function seed(db, spaceId) {
  insertMemory(db, {
    spaceId,
    dimension: 'fact',
    content: '预算 1.5 万，只在官方店买',
    sourceSessionId: 's-1',
  })
  insertMemory(db, {
    spaceId,
    dimension: 'personality',
    content: '讨厌风扇噪音，优先轻薄本',
    sourceSessionId: 's-1',
  })
}

test('markdown export is readable and keeps a single backup notice', (t) => {
  const { db, spaceId } = fixture(t)
  seed(db, spaceId)
  const result = exportMemoriesMarkdown(db, { spaceId })
  assert.equal(result.count, 2)
  assert.match(result.filename, /^tonglian-memories-.+\.md$/)
  assert.match(result.content, /## 空间：/)
  assert.match(result.content, /### fact/)
  assert.match(result.content, /预算 1\.5 万/)
  assert.match(result.content, /只读备份/)
})

test('json export round-trips through parseMemories', (t) => {
  const { db, spaceId } = fixture(t)
  seed(db, spaceId)
  const exported = exportMemoriesJson(db, { spaceId })
  const parsed = parseMemories(exported.content, 'json', spaceId)
  assert.equal(parsed.errors.length, 0)
  assert.equal(parsed.entries.length, 2)
  assert.deepEqual(
    parsed.entries.map((entry) => entry.content).sort(),
    ['预算 1.5 万，只在官方店买', '讨厌风扇噪音，优先轻薄本'].sort(),
  )
})

test('markdown export round-trips through parseMemories', (t) => {
  const { db, spaceId } = fixture(t)
  seed(db, spaceId)
  const exported = exportMemoriesMarkdown(db, { spaceId })
  const parsed = parseMemories(exported.content, 'markdown', spaceId)
  assert.equal(parsed.entries.length, 2)
  assert.equal(parsed.entries[0].content.includes('只读备份'), false)
})

test('preview reports accepted, duplicates, secrets and overlong entries without writing', (t) => {
  const { db, spaceId } = fixture(t)
  seed(db, spaceId)
  const content = [
    '### fact',
    '- 预算 1.5 万，只在官方店买',
    '- 新的稳定事实：每周三晚上跑步',
    '- api_key: sk-abcdefghijklmnopqrstuvwx',
    `- ${'很长的记忆'.repeat(900)}`,
  ].join('\n')
  const preview = previewMemories(db, { content, format: 'markdown', spaceId })
  assert.equal(preview.ok, true)
  assert.equal(preview.accepted, 1)
  assert.equal(preview.duplicates, 1)
  assert.equal(preview.invalid, 2)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_queue').get().n, 0)
  assert.match(preview.notice, /候选队列/)
})

test('commit enqueues proposals only and requires confirmation', (t) => {
  const { db, spaceId } = fixture(t)
  seed(db, spaceId)
  const content = '- 新的稳定事实：每周三晚上跑步'
  assert.equal(commitMemories(db, { content, format: 'markdown', spaceId }).error, 'CONFIRM_REQUIRED')

  const result = commitMemories(db, { content, format: 'markdown', spaceId, confirm: true })
  assert.equal(result.ok, true)
  assert.equal(result.queued, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_queue WHERE status = ?').get('pending').n, 1)
  // The memory store itself must not grow.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 2)
})

test('persona export contains global and per-session text', (t) => {
  const { db } = fixture(t)
  setPersonaProfile(db, { text: '冷静、诚实、先给结论', updatedBy: 'human' })
  const json = JSON.parse(exportPersonaJson(db, { sessionId: 'session-a' }).content)
  assert.equal(json.global.text, '冷静、诚实、先给结论')
  assert.equal(json.session, null)
  const markdown = exportPersonaMarkdown(db, {})
  assert.match(markdown.content, /冷静、诚实、先给结论/)
})

test('persona preview flags overwrite and commit replaces or appends', (t) => {
  const { db } = fixture(t)
  setPersonaProfile(db, { text: '旧人格', updatedBy: 'human' })
  const preview = previewPersona(db, { content: '新人设卡', mode: 'replace' })
  assert.equal(preview.ok, true)
  assert.equal(preview.willOverwrite, true)
  assert.equal(commitPersona(db, { content: '新人设卡', mode: 'replace' }).error, 'CONFIRM_REQUIRED')

  const replaced = commitPersona(db, { content: '新人设卡', mode: 'replace', confirm: true })
  assert.equal(replaced.ok, true)
  assert.equal(JSON.parse(exportPersonaJson(db, {}).content).global.text, '新人设卡')

  const appended = commitPersona(db, { content: '补充：先给结论', mode: 'append', confirm: true })
  assert.equal(appended.ok, true)
  assert.match(JSON.parse(exportPersonaJson(db, {}).content).global.text, /新人设卡[\s\S]*补充：先给结论/)
})

test('one-click bundle carries memories and persona in one file', (t) => {
  const { db, spaceId } = fixture(t)
  seed(db, spaceId)
  setPersonaProfile(db, { text: '冷静', updatedBy: 'human' })
  const bundle = JSON.parse(exportBundle(db, {}).content)
  assert.equal(bundle.memories.memories.length, 2)
  assert.equal(bundle.persona.global.text, '冷静')
  assert.match(bundle.note, /只读备份/)
})

test('import preview rejects an oversized file', (t) => {
  const { db, spaceId } = fixture(t)
  const preview = previewMemories(db, { content: 'x'.repeat(2 * 1024 * 1024 + 1), format: 'markdown', spaceId })
  assert.equal(preview.ok, false)
  assert.equal(preview.error, 'FILE_TOO_LARGE')
})

test('a new space can receive its own import', (t) => {
  const { db } = fixture(t)
  const space = createSpace(db, { name: 'Work' })
  const result = commitMemories(db, {
    content: '- 工作事实：晨会 9:30',
    format: 'markdown',
    spaceId: space.id,
    confirm: true,
  })
  assert.equal(result.queued, 1)
})
