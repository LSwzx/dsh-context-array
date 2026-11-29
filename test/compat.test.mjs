import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { COMPAT_RULES, createCompatDetector, readPromptBudget } from '../src/compat.js'

function ctxWith(names, { enabled = true } = {}) {
  return {
    get: (service) =>
      service === 'pluginManager'
        ? { listPlugins: async () => names.map((moduleName) => ({ moduleName, enabled })) }
        : undefined,
  }
}

const config = { compactionMode: 'fold' }

test('compaction conflict is hard with fold and disappears with off', async () => {
  const folded = await createCompatDetector({ ctx: ctxWith(['billion-context']), config }).scan()
  assert.equal(folded.hard, 1)
  assert.equal(folded.conflicts[0].id, 'compaction-provider')

  const off = await createCompatDetector({
    ctx: ctxWith(['billion-context']),
    config: { compactionMode: 'off' },
  }).scan()
  assert.equal(off.conflicts.some((item) => item.id === 'compaction-provider'), false)
})

test('the report classifies the known ecosystem plugins by severity', async () => {
  const names = [
    'dsh-cross-session',
    'dsh-soul-md',
    'dsh-shared-memory',
    'dsh-seekmemory',
    'dsh-memewiki',
    'dsh-context',
    'dsh-xingxi',
    'dsh-context-array',
  ]
  const report = await createCompatDetector({ ctx: ctxWith(names), config }).scan()
  assert.equal(report.hard, 2)
  assert.equal(report.warn, 2)
  const ids = new Map(report.conflicts.map((item) => [item.id, item.severity]))
  assert.equal(ids.get('directed-channel'), 'hard')
  assert.equal(ids.get('persona-injector'), 'hard')
  assert.equal(ids.get('memory-injection-shared'), 'warn')
  assert.equal(ids.get('memory-index-seek'), 'warn')
  assert.equal(ids.get('memory-terminology'), 'info')
  assert.equal(ids.has('dashboard'), true)
  assert.equal(ids.has('visualization'), true)
  assert.equal(
    report.conflicts.some((item) => item.plugin === 'dsh-context-array'),
    false,
    'never reports itself as the dsh-context dashboard',
  )
})

test('a missing plugin manager is reported, not thrown', async () => {
  const report = await createCompatDetector({ ctx: { get: () => undefined }, config }).scan()
  assert.equal(report.unavailable, true)
  assert.equal(report.conflicts.length, 0)
  assert.match(report.note, /不会自动关闭/)
})

test('disabled plugins are ignored', async () => {
  const report = await createCompatDetector({
    ctx: ctxWith(['dsh-cross-session'], { enabled: false }),
    config,
  }).scan()
  assert.equal(report.conflicts.length, 0)
})

test('the prompt budget is read from the last usage row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-array-compat-'))
  const file = path.join(dir, 'usage.jsonl')
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ at: '2026-11-29T00:00:00Z', systemTokens: 100, prefixTokens: 100, prefixHit: 1 }),
      '{"torn":',
      JSON.stringify({ at: '2026-11-29T01:00:00Z', systemTokens: 2000, prefixTokens: 19000, prefixHit: 1 }),
    ].join('\n'),
  )
  const budget = readPromptBudget(file)
  assert.equal(budget.systemTokens, 2000)
  assert.equal(budget.prefixTokens, 19000)
  assert.equal(budget.prefixHit, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('every rule carries a manual action and never an auto-disable instruction', () => {
  for (const rule of COMPAT_RULES) {
    assert.ok(rule.action.length > 0)
    assert.doesNotMatch(rule.action, /自动关闭|一键关闭|自动禁用/)
  }
})
