# 与现有插件生态的兼容、冲突检测与迁移方案

> 状态：方案文档（2026-11-29 修订）。本文只描述策略与规划，**不包含代码改动**。
> 两条不可动摇的原则：
> **1. 省 token 优先**；**2. 记忆不能由人直接修改**（1、2 冲突时以 1 为先）。
> 另：**插件不自动删/停任何插件**，只检测、提示用户自己关。

## 0. 先纠正一处过时信息

"人格冻结、改人设要开新会话"是 **1.1.0 之前**的行为。当前 1.1.1：

- 人格按**对话**保存，全局有一份默认；
- 提示词段每轮实时读取，**不冻结**；面板改完下一轮生效；
- 通联有前缀命中指标（`usage.jsonl` 的 `prefixHit` / `prefixTokens` / `prefixHitTokens`），尚未在面板展示。

## 1. 冲突全景（含版本与真实角色）

### 1.1 压缩

| 插件 | 版本 | 角色 | 与通联的关系 |
|---|---|---|---|
| billion-context | 0.1.216 | 真正折叠历史，占用 `ctx.compaction` | **硬冲突**，只能有一个主 |
| dsh-context | 0.82.1 | 仪表盘/命令，不参与压缩 | 可共存 |
| 通联 | 1.1.1 | `fold` 时也注册 `ctx.compaction` | 默认会撞 |

### 1.2 记忆与人格

| 插件 | 版本 | 真实角色 |
|---|---|---|
| dsh-shared-memory | 0.1.0 | 每轮注入的"最近发生"，兼单向广播 |
| dsh-seekmemory | 0.0.1 | 后台从对话抽条目进 `memory.db`（索引，不是正本） |
| dsh-soul-md | 0.11.0 | 人设卡（硬事实）+ 长期记忆，整卡注入 |
| dsh-xingxi | 0.3.7 | 把档案画成星图，只读 |
| dsh-memewiki | 0.1.20 | 梗词库，也会往上下文塞东西（术语层） |
| 通联 | 1.1.1 | SQLite 五维 + 空间隔离 + 混合检索 + 面板 |

### 1.3 跨会话通信

| 插件 | 版本 | 通道 | 与通联的关系 |
|---|---|---|---|
| dsh-cross-session | 0.1.0 | 定向投话 + 叫醒 | 与 inbox 重复 |
| dsh-shared-memory | 0.1.0 | 单向广播 | 不同语义，可保留 |
| coopanion-connector-dsh | 0.2.26 | 桌宠 loopback WebSocket | 独立出口，保留 |
| 通联 inbox | 1.1.1 | 定向投递 + 唤醒 + 限流/跳数/去重 | 定向消息唯一通道 |

## 2. 核心决策（按"省 token 优先"定）

| 决策点 | 选择 | token 账 |
|---|---|---|
| 压缩 | 过渡期通联 `off`，billion-context 继续折叠 | 保留折叠省下的历史 token |
| shared-memory | **一次性导入后关闭每轮注入** | 每轮省掉这段注入 |
| seekmemory | 导入后**关闭后台抽取** | 省掉抽取调用与后续重复条目 |
| 档案（日记/原话） | **只建索引**，正文不复制；检索只回 ≤300 字摘要 + 路径 | 不把长文喂给模型 |
| 通联自身检索 | **按需 `memory_search`**，不做每轮自动注入 | 不产生隐藏的每轮开销 |
| 人格 | 只留一处：`personaFile` 读 soul-md 卡，关 soul-md 注入 | 去掉重复的整卡 |
| 定向消息 | 只走 inbox | 不重复计费、不重复唤醒 |
| 广播 / 桌宠 / xingxi | 保持原样 | 广播不占提示词；其余只读 |
| memewiki | 留在术语层，不并入五维；token 紧时可改成按需工具 | 通联不复制 |

## 3. 插件冲突检测（新增功能）

### 3.1 原则

- **只检测、提示、记录**，不自动禁用、不自动删除、不改别人的配置；
- 用户看到提示后自己决定关哪个；
- 检测结果进入面板与 `events.jsonl`，便于回查。

### 3.2 检测内容

| 检测项 | 数据来源 | 级别 |
|---|---|---|
| 压缩提供者冲突 | 已安装插件清单（billion-context 等）+ 本插件 `compactionMode` | hard |
| 定向消息通道重复 | 已安装的 cross-session / 工具注册表里有 `sessions_send` | hard |
| 人格注入重复 | 已安装 soul-md 且其注入开启（清单/配置可见时） | hard |
| 记忆角色重叠 | shared-memory / seekmemory / soul-md / memewiki 的注入开启 | warn |
| 提示词体积 | 上一轮 `systemTokens` / `prefixTokens` 与本插件段的占比 | info |
| 只读可视化 | xingxi | 无冲突（仅列出） |

### 3.3 输出

`GET /compat`（规划）：

```json
{
  "checkedAt": "2026-11-29T...",
  "conflicts": [
    {
      "id": "compaction-provider",
      "area": "compaction",
      "plugin": "billion-context",
      "version": "0.1.216",
      "severity": "hard",
      "message": "billion-context 与本插件都想接管 ctx.compaction",
      "action": "二选一：保留 billion-context 时把本插件 compactionMode 设为 off；或先关 billion-context 再开 fold"
    }
  ],
  "promptBudget": { "systemTokens": 0, "pluginShare": 0 },
  "note": "本插件不会自动关闭任何插件"
}
```

- 事件：`compat/checked`、`compat/conflict-detected`；
- 面板：顶部「兼容性」卡片，逐条列出冲突与**手动操作建议**，不提供"一键关闭"；
- 触发：插件激活时检测一次、打开面板时再检测（只读，成本很低）。

### 3.4 不做什么

- 不读取/修改其他插件的配置；
- 不通过工具调用去禁用别人；
- 不把"建议"做成自动动作。

## 4. 压缩

过渡期：

```yaml
compactionMode: off
```

- billion-context 继续折叠；dsh-context 继续做仪表盘；
- 通联的记忆 / 人格 / 面板 / 留言箱全部照常；
- 面板的兼容卡片提示："检测到 billion-context，本插件压缩已让位；如需切换，先手动关闭对方再开 fold"。

切换时由用户手动：关 billion-context → 通联 `fold` → 重载 → 确认无 `compaction/provider-conflict`。

规划：`compactionMode: auto` 探测到外部占用即自动退到 `observe`（不自动关别人）。

## 5. 记忆：按角色接入，不做第五份

### 5.1 正本归属

| 领域 | 正本 | 通联接法 | 是否复制 |
|---|---|---|---|
| 人设/硬事实 | soul-md 卡 | 读卡（`personaFile`） | 不复制 |
| 最近发生 | shared-memory | 导入一次后只读；关闭每轮注入 | 历史导入一次 |
| 档案 | F 盘文本 | 只建索引（`source_path` + 摘要 + 向量） | 不复制正文 |
| 后台索引 | seekmemory `memory.db` | 导入后停抽取 | 可导入 |
| 梗词 | memewiki | 不纳入五维 | 不复制 |
| 可视化 | xingxi | 无动作 | — |

通联的定位：**统一检索/索引层 + 新结构化记忆的唯一写路径**，不是第五套正本。

### 5.2 人类不能直接改记忆

- 面板保持只读：没有编辑/删除入口，`POST /memories/delete` 恒 `403`；
- 导入是一次性迁移动作，条目带 `source` / `import_hash` / `imported_at`，导入后仍不可手改；
- Markdown 导出只是**只读备份**，不提供"改导出再导回"的通路；
- 档案源文件人类当然可以改，但它是"档案正本"，不是通联的记忆库；通联只重建索引。

### 5.3 三阶段

**A 共存**：只接新记忆，不导入、不动外部文件。

**B 按角色接**：

1. 人格：`personaFile` 读 soul-md 卡，关 soul-md 注入；
2. 最近发生：导入 shared-memory 当前内容 → 关它的每轮注入（广播可留）；
3. 索引：导入 seekmemory → 停后台抽取；
4. 档案：配置只读目录，只建索引；检索只回摘要 + 路径；
5. memewiki / xingxi / 桌宠：不动。

**C 收敛**：外部记忆插件停止注入，通联成为新记忆唯一写路径。

## 6. 人格

- 只保留一个注入源：`personaFile` 读 soul-md 卡，关闭 soul-md 注入；
- 或一次性导入后在面板维护；
- 迁移后核对 `systemTokens` / `prefixTokens`，确认没有翻倍；
- 通联人格实时生效，不需要"开新会话"。

## 7. 迁移顺序（已定，按此执行）

1. 备份：F 盘文本、`memory.db`、soul-md 卡、通联库；
2. 装通联，`compactionMode: off`；看面板兼容卡片，**由用户手动关闭**冲突插件（通联只提示）；
3. 人格：配 `personaFile`，关 soul-md 注入；
4. shared-memory：导入当前内容 → 关每轮注入（广播保留）；
5. seekmemory：导入 → 停后台抽取；
6. 档案目录：配置只读索引（索引功能上线前用 grep）；
7. cross-session：drain 后由用户停用，定向消息改用 inbox；
8. 广播、桌宠、xingxi、memewiki：不动；
9. 并行 1–2 天；
10. 需要压缩时，用户手动关 billion-context 后再开通联 `fold`。

## 8. 当前 vs 规划

| 能力 | 1.1.1 | 1.2.0（规划） |
|---|---|---|
| 压缩退出 | ✅ `compactionMode: off` | `auto` 自动让位 |
| 人格实时 | ✅ | `personaFile` |
| 留言箱 | ✅ | `inboxTools` 开关 |
| 冲突检测 | ❌ | `GET /compat` + 面板卡片 + 事件 |
| 记忆导入/导出 | 手动脚本 | `import-external.mjs` / `export-markdown.mjs` |
| 档案只读索引 | ❌ | 目录索引 + 摘要截断 |
| shared-memory 只读接入 | ❌ | `memorySources` |
| 提示词预算展示 | ❌ | 兼容卡片内显示 |

## 9. 不做什么

- 不自动关闭/卸载/修改任何插件；
- 不做第五套记忆正本，不复制档案正文与梗词；
- 不让人通过面板或导出文件直接修改记忆；
- 不同时保留两条定向消息通道，不让人格出现两处注入；
- 不把广播（shared-memory）硬塞进 1:1 inbox。

## 10. 一句话

**压缩让给 billion-context；定向消息只走 inbox；记忆按角色接（人设读卡、最近发生导入一次后关注入、
档案只索引、seekmemory 导入后停抽取）；人格只留一处；冲突只提示不代劳。**
所有取舍先看 token 账，其次守住"记忆不可由人直接改"。
