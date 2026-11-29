/**
 * Compatibility detection against the surrounding plugin stack.
 *
 * Read-only by design: this module only inspects the installed plugin list and the
 * deployment config, then returns conflicts with a **manual** recommendation. It never
 * disables, removes or reconfigures another plugin — the user decides what to close.
 *
 * Known ecosystem (as of 2026-11-29):
 *   billion-context 0.1.216  compaction provider          -> hard conflict with fold
 *   dsh-context 0.82.1       dashboard only               -> coexists
 *   dsh-cross-session 0.1.0  directed messages            -> duplicates inbox
 *   dsh-shared-memory 0.1.0  recent broadcast + injection -> import once, then turn injection off
 *   dsh-seekmemory 0.0.1     background index             -> import, then stop extraction
 *   dsh-soul-md 0.11.0       persona card injection       -> duplicate persona injection
 *   dsh-memewiki 0.1.20      terminology injection        -> token overlap (info/warn)
 *   dsh-xingxi 0.3.7         read-only visualization      -> no conflict
 */

import fs from 'node:fs'

/** Detection rules. `when` gets the resolved config; `match` is matched against moduleName. */
export const COMPAT_RULES = Object.freeze([
  {
    id: 'compaction-provider',
    area: 'compaction',
    match: 'billion-context',
    plugin: 'billion-context',
    severity: 'hard',
    message: 'billion-context 与本插件都想接管 ctx.compaction（历史折叠只能有一个主）。',
    action:
      '二选一：保留 billion-context 时，把本插件 compactionMode 设为 off；或先手动关闭 billion-context，再把本插件设为 fold，并在 events.jsonl 确认没有 compaction/provider-conflict。',
    when: (config) => config.compactionMode !== 'off',
  },
  {
    id: 'directed-channel',
    area: 'messaging',
    match: 'dsh-cross-session',
    plugin: 'dsh-cross-session',
    severity: 'hard',
    message: 'dsh-cross-session 与本插件 inbox 都提供定向投递，两个都开会有两条通道。',
    action: '先把 cross-session 的待发消息处理完，再手动停用它，之后统一用 inbox_send / inbox_list。',
    when: () => true,
  },
  {
    id: 'persona-injector',
    area: 'persona',
    match: 'dsh-soul-md',
    plugin: 'dsh-soul-md',
    severity: 'hard',
    message: 'dsh-soul-md 会把人设卡整段注入，本插件也有 L1/L3/L4 + 人格段，两处注入会重复。',
    action: '只保留一个注入源：关闭 soul-md 的注入（卡片文件可留给本插件 personaFile 读取），或在面板导入人格后停用它。',
    when: () => true,
  },
  {
    id: 'memory-injection-shared',
    area: 'memory',
    match: 'dsh-shared-memory',
    plugin: 'dsh-shared-memory',
    severity: 'warn',
    message: 'dsh-shared-memory 每轮注入“最近发生”；迁移后可只保留广播，关闭它的每轮注入以省 token。',
    action: '先导入当前内容到 recent，再关闭它的每轮注入；单向广播可以继续保留。',
    when: () => true,
  },
  {
    id: 'memory-index-seek',
    area: 'memory',
    match: 'dsh-seekmemory',
    plugin: 'dsh-seekmemory',
    severity: 'warn',
    message: 'dsh-seekmemory 在后台抽取条目并写入 memory.db；它是可重建的索引，不是正本。',
    action: '导入已有条目后停掉后台抽取，避免与本插件重复、也省抽取开销。',
    when: () => true,
  },
  {
    id: 'memory-terminology',
    area: 'memory',
    match: 'dsh-memewiki',
    plugin: 'dsh-memewiki',
    severity: 'info',
    message: 'dsh-memewiki 是梗词/术语层，也会往上下文塞内容；不属于五维记忆。',
    action: '无需迁移；token 紧张时可把它的注入改成按需工具。',
    when: () => true,
  },
  {
    id: 'dashboard',
    area: 'observability',
    match: 'dsh-context',
    plugin: 'dsh-context',
    severity: 'info',
    message: 'dsh-context 只做上下文构成仪表盘，不参与压缩。',
    action: '可以共存，无需操作。',
    when: () => true,
  },
  {
    id: 'visualization',
    area: 'observability',
    match: 'dsh-xingxi',
    plugin: 'dsh-xingxi',
    severity: 'info',
    message: 'dsh-xingxi 只读展示档案星图，不写记忆。',
    action: '可以共存，无需操作。',
    when: () => true,
  },
])

/**
 * Read the last usage row, so the panel can show the real prompt budget.
 *
 * @param {string} usageLogPath
 * @returns {{ at: string, systemTokens: number, prefixTokens: number, prefixHit: number,
 *   inputTokens: number, cacheReadTokens: number } | null}
 */
export function readPromptBudget(usageLogPath) {
  try {
    const text = fs.readFileSync(usageLogPath, 'utf8').trim()
    if (text === '') return null
    const rows = text.split('\n')
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      try {
        const row = JSON.parse(rows[index])
        return {
          at: row.at ?? null,
          systemTokens: Number(row.systemTokens ?? 0) || 0,
          prefixTokens: Number(row.prefixTokens ?? 0) || 0,
          prefixHit: Number(row.prefixHit ?? 0) || 0,
          inputTokens: Number(row.inputTokens ?? 0) || 0,
          cacheReadTokens: Number(row.cacheReadTokens ?? 0) || 0,
        }
      } catch {
        // Skip a torn/partial line and keep looking backwards.
      }
    }
    return null
  } catch {
    return null
  }
}

/** @param {string} value */
function normalized(value) {
  return String(value ?? '').toLowerCase()
}

/**
 * Read installed plugins from the plugin manager. Missing service or failure is not a
 * conflict by itself; the report carries a note instead.
 *
 * @param {any} ctx
 * @param {(error: unknown) => void} warn
 */
export async function listInstalledPlugins(ctx, warn = () => {}) {
  const manager = ctx?.get?.('pluginManager')
  if (!manager || typeof manager.listPlugins !== 'function') {
    return { plugins: [], unavailable: true }
  }
  try {
    const entries = (await manager.listPlugins()) ?? []
    const plugins = entries.map((entry) => ({
      moduleName: String(entry?.moduleName ?? entry?.entryId ?? ''),
      entryId: entry?.entryId ?? null,
      enabled: entry?.enabled === true,
    }))
    return { plugins, unavailable: false }
  } catch (error) {
    warn(error)
    return { plugins: [], unavailable: true }
  }
}

/**
 * Build a compatibility report from the installed plugin list.
 *
 * @param {{ ctx: any, config: object, warn?: (error: unknown) => void, budgetPath?: string }} input
 */
export function createCompatDetector({ ctx, config, warn = () => {}, budgetPath = null }) {
  let last = null

  async function scan() {
    const { plugins, unavailable } = await listInstalledPlugins(ctx, warn)
    const conflicts = []
    for (const rule of COMPAT_RULES) {
      if (typeof rule.when === 'function' && !rule.when(config)) continue
      const token = normalized(rule.match)
      const match = plugins.find((plugin) => {
        if (!plugin.enabled) return false
        const name = normalized(plugin.moduleName)
        // Compare package names, not arbitrary substrings: "dsh-context" must not match
        // "dsh-context-array" (this plugin) and "$scope/x" matches "x".
        return name === token || name.endsWith('/' + token)
      })
      if (!match) continue
      conflicts.push({
        id: rule.id,
        area: rule.area,
        plugin: rule.plugin,
        version: null,
        moduleName: match.moduleName,
        severity: rule.severity,
        message: rule.message,
        action: rule.action,
      })
    }
    conflicts.sort((left, right) => {
      const rank = { hard: 0, warn: 1, info: 2 }
      return (rank[left.severity] ?? 3) - (rank[right.severity] ?? 3)
    })
    const report = {
      checkedAt: new Date().toISOString(),
      plugins: plugins.map((plugin) => plugin.moduleName).sort(),
      unavailable,
      conflicts,
      hard: conflicts.filter((conflict) => conflict.severity === 'hard').length,
      warn: conflicts.filter((conflict) => conflict.severity === 'warn').length,
      promptBudget: budgetPath ? readPromptBudget(budgetPath) : null,
      note: '本插件只检测并提示，不会自动关闭或删除任何插件；请按建议手动操作。',
    }
    last = report
    return report
  }

  return { scan, last: () => last }
}
