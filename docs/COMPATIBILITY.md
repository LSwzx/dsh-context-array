# 与现有插件生态的兼容与迁移方案

> 状态：方案文档（2026-11-29 修订）。只描述迁移路径与规划，**不包含代码改动**。
> 目标：让已经养了一段时间、装了一堆插件的用户，把压缩、记忆、人格、跨会话通信平滑过渡到
> `dsh-context-array`（通联），而不是"装上去就打架"。

## 0. 先纠正一处过时信息

排查里说"人格冻结、改人设要开新会话"是 **1.1.0 之前**的行为。当前版本（1.1.1）：

- 人格按**对话**保存（`session_persona_profile`），另有全局默认 `persona_profile`；
- 提示词段用 **text provider 每轮实时读取**，不冻结快照；
- 面板「人格」页可任选对话修改，**下一轮生效**。

所以"改卡即生效"可以保留。另外通联本身有前缀命中指标（`usage.jsonl` 的
`prefixHit` / `prefixTokens` / `prefixHitTokens`），只是尚未在面板展示。

## 1. 冲突全景（含版本与真实角色）

### 1.1 压缩

| 插件 | 版本 | 角色 | 与通联的关系 |
|---|---|---|---|
| billion-context | 0.1.216 | 真正折叠历史，占用 `ctx.compaction` | **硬冲突**，只能有一个主 |
| dsh-context | 0.82.1 | 仪表盘/命令，不参与压缩 | 可以共存 |
| 通联 | 1.1.1 | `compactionMode: fold` 时也注册 `ctx.compaction` | 默认会撞 |

### 1.2 记忆与人格

| 插件 | 版本 | 真实角色 |
|---|---|---|
| dsh-shared-memory | 0.1.0 | 每轮注入的"最近发生"，同时承担单向广播 |
| dsh-seekmemory | 0.0.1 | 后台从对话抽条目进 `memory.db`，是索引不是正本 |
| dsh-soul-md | 0.11.0 | 人设卡（硬事实）+ 长期记忆，整卡注入 |
| dsh-xingxi | 0.3.7 | 把档案画成星图，只读可视化 |
| dsh-memewiki | 0.1.20 | 梗词库，也会往上下文塞东西（术语层，不是记忆） |
| 通联 | 1.1.1 | SQLite 五维 + 空间隔离 + 混合检索 + 面板 |

### 1.3 跨会话通信

| 插件 | 版本 | 通道 | 与通联的关系 |
|---|---|---|---|
| dsh-cross-session | 0.1.0 | 定向投话 + 叫醒 | 与通联 `inbox_send` 功能重复 |
| dsh-shared-memory | 0.1.0 | 单向广播，谁都能读 | 不同语义，可保留 |
| coopanion-connector-dsh | 0.2.26 | 通往桌宠的 loopback WebSocket | 第三个出口，与通联无关，保留但避免重复投递 |
| 通联 inbox | 1.1.1 | 定向投递 + 唤醒 + 限流/跳数/去重 | 建议作为定向消息的唯一通道 |

## 2. 基础判断：不是"一个功能四份实现"，而是"角色重叠"

排查里那句"四个都长着记忆的脸，但正本只有一个"是对的。领域正本应按角色划分：

| 领域 | 正本 | 说明 |
|---|---|---|
| 人设 / 硬事实 | soul-md 卡片 | 人格与不变的事实 |
| 最近发生 | shared-memory | 近期事件、口头近况 |
| 档案（日记、原话） | F 盘文本 | 只读、可 grep、可备份 |
| 后台索引 | seekmemory `memory.db` | 可从档案重建，不是必须保护的正本 |
| 梗词 / 术语 | memewiki | 语言层，不参与五维记忆 |
| 可视化 | xingxi | 只读，不写任何数据 |
| 定向消息 | cross-session → 通联 inbox | 二选一 |
| 广播 | shared-memory | 与定向消息分开 |
| 桌宠连接 | coopanion | 外部出口，不属于记忆 |

**通联的定位（关键）**：

> 通联不是"第五套记忆"，而是 **统一的检索/索引层 + 新结构化记忆的唯一写路径**。
> 已有领域正本继续留在原处：人设卡还是卡、档案还是 F 盘文本、广播还是广播；
> 通联负责把它们"查得到、按空间隔开、有面板可审计"，并把新产生的结构化记忆收进一个地方。

结论：**不做全量复制导入，只做"按角色接入"**。复制四份是当前的问题，复制成五份不是解法。

## 3. 压缩：过渡期让通联退出

通联的 `fold` 会注册 `ctx.compaction`；billion-context 也占这个位置，只能二选一。

**过渡期（推荐）**：

```yaml
# cordis.patch.yml
compactionMode: off
```

- billion-context 继续折叠；
- dsh-context 继续做仪表盘（它不占压缩位置）；
- 通联的 L1/L3/L4、检索、留言箱、面板、人格全部照常；
- 暂时失去通联的 85% 自动折叠与压力告警。

**切换时机**：先关 billion-context 的压缩 → 通联改 `fold` → 重载 → 在 `events.jsonl`
确认没有 `compaction/provider-conflict`。

**规划**：`compactionMode: auto` 启动时探测 `ctx.compaction`，被占用就自动退到 `observe`；
面板显示"当前压缩提供者：通联 / 外部 / 无"。

## 4. 跨会话通信：定向、广播、桌宠三条线分开

| 通道 | 语义 | 保留策略 |
|---|---|---|
| 通联 inbox | 1:1 定向，可唤醒，有限流/冷却/跳数/去重 | **定向消息的唯一通道** |
| dsh-cross-session | 1:1 定向 | 停用；把待发消息处理完 |
| dsh-shared-memory | 1:N 广播，不针对某个会话 | 可保留，不并入 inbox |
| coopanion-connector-dsh | 桌宠 loopback | 保留；不要再把同一条消息同时发给桌宠和 inbox |

规则：

1. 定向消息只走一条：`inbox_send`（需要立即行动再加 `wake: true`）；
2. 广播继续用 shared-memory，不试图把广播塞进 1:1 inbox；
3. 桌宠是独立出口，发完 inbox 不必再发一份给桌宠；
4. 迁移时先 drain cross-session 的待发消息，再停用它。

**规划**：`inboxTools: false`（保留面板与库、不注册工具）、外部待发队列导入适配、
`GET /compat` 显示"当前消息通道"。

## 5. 记忆：按角色接入，不做第五份

### 5.1 各来源怎么接

| 来源 | 正本 | 通联怎么接 | 是否复制 |
|---|---|---|---|
| soul-md 人设卡 | 卡片文本 | `personaFile` 直接读卡（规划中）；或一次性导入人格 | 不复制正文（读文件） |
| shared-memory 最近发生 | shared-memory 文件/行 | 读只读源，检索时并入 `recent`；迁移后关闭它的每轮注入 | 可选导入历史，之后只读 |
| 档案（日记/原话） | F 盘文本 | 建**索引**（source_path + 摘要 + 向量），正文仍在原文件 | 不复制正文 |
| seekmemory | `memory.db`（索引） | 一次性导入已抽取条目，或作为只读检索源 | 可导入；它不是正本 |
| xingxi | 只读可视化 | 无动作 | — |
| memewiki | 梗词库 | 不纳入五维记忆；保留其术语注入，避免和 L1/L3 重复 | 不复制 |

### 5.2 三阶段过渡

**阶段 A：共存（零迁移）**

- 通联 `compactionMode: off`；先只管理**新产生**的记忆；
- 旧插件照旧工作，不导入、不修改任何外部文件；
- 面板能看到通联自己的记忆，外部记忆暂不出现。

**阶段 B：按角色接入**

1. 人格：配置 `personaFile` 指向 soul-md 卡片，关闭 soul-md 的注入；
2. 最近发生：把 shared-memory 的当前内容一次导入 `recent`，然后关闭它的每轮注入（广播保留）；
3. 索引：把 seekmemory 已抽取条目导入（带 `source` 溯源），之后可停掉后台抽取；
4. 档案：配置档案目录为只读源，通联只建索引，检索结果带 `source_path`，点开回到原文件；
5. memewiki / xingxi / 桌宠：保持原状。

**阶段 C：收敛**

- 外部记忆插件转为只读或停用注入，通联成为新结构化记忆的唯一写路径；
- 需要"文本可读可改"时用 Markdown 导出（规划中）；
- 需要 grep 时直接 grep 导出目录或原档案。

### 5.3 去重与冲突

- 导入条目带 `source`、`source_id`、`import_hash`、`imported_at`；
- 内容哈希去重；语义近似只标记"疑似重复"，不自动删除；
- 同一属性冲突时走取代链（`supersedesId`），旧版本只在面板可见；
- 只读档案源的索引会随文件 mtime/hash 更新，正文永远不复制。

## 6. 人格：只保留一个注入源

- soul-md 整卡注入 + 通联 L1/L3/L4/人格段同时开启 = 同一段身份出现两遍，长度叠加；
- 推荐：通联 `personaFile` 读 soul-md 卡，关闭 soul-md 注入；改卡下一轮生效；
- 或一次性导入人格后停用 soul-md 注入，在面板维护；
- 迁移后实测 `usage.jsonl` 的 `prefixTokens` / `systemTokens`，确认没有翻倍。

## 7. 推荐过渡顺序

1. 备份：F 盘文本、`memory.db`、soul-md 卡、通联库；
2. 装通联，`compactionMode: off`，重载，确认无 `compaction/provider-conflict`；
3. 人格：配置 `personaFile`，关闭 soul-md 注入，验证提示词里人格只出现一次；
4. 最近发生：导入 shared-memory 当前内容，关闭其每轮注入（广播可留）；
5. 索引：导入 seekmemory 条目，停后台抽取（或保留只读）；
6. 档案：配置只读档案目录（在索引功能上线前，继续用 grep）；
7. 定向消息：drain cross-session，停用它，改用 inbox；广播与桌宠不动；
8. 并行 1–2 天，抽查检索与面板；
9. 需要压缩时，最后再切通联 `fold`。

## 8. 当前版本可用 vs 规划中

| 能力 | 1.1.1 | 规划（1.2.x） |
|---|---|---|
| 压缩退出 | ✅ `compactionMode: off` | `auto` 自动避让 |
| 人格实时生效 | ✅ | `personaFile` 读 soul-md 卡 |
| 留言箱接管定向消息 | ✅ | `inboxTools` 开关、外部队列导入 |
| 最近发生只读接入 | ❌ | `memorySources` 只读源 |
| 档案索引（不复制正文） | ❌ | 档案目录索引 + `source_path` |
| seekmemory 导入 | 手动脚本 | `tools/import-external.mjs` |
| Markdown 导出 | ❌ | `tools/export-markdown.mjs` |
| 兼容状态面板/接口 | ❌ | `GET /compat`、面板"兼容状态" |

## 9. 不做什么

- 不把通联做成第五套记忆正本；不复制档案正文、不复制梗词库；
- 不读写对方私有数据目录；导入只读原文件；
- 不自动删除"疑似重复"；
- 检测到外部压缩提供者时不强行注册 `ctx.compaction`；
- 不同时保留两条定向消息通道，不让人格出现两处注入；
- 不试图合并广播（shared-memory）与 1:1 inbox 的语义。

## 10. 一句话结论

**压缩让给 billion-context；定向消息只走 inbox；记忆按角色接（人设读卡、最近发生只读、档案只索引、
seekmemory 可导入）；人格只留一处；xingxi / memewiki / 桌宠保持原样。**
通联做的是"统一的检索、隔离与面板"，不是第五份记忆。
