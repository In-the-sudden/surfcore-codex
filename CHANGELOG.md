# Changelog

## [0.1.10] - 2026-12-04

### Added
- **3D 记忆云（Canvas 2D 伪 3D 星图）**：新增 `GET /api/memory/cloud` 聚合接口与零依赖纯原生面板引擎 `plugin/panel/memory-cloud.js`，支持主题星团 / 对话星环 / 时间轨道三种布局、模拟召回灯光点亮、节点详情抽屉快捷操作与卡片编辑、近 7 天 / 近 30 天 / 全部时间筛选、类型/关键词过滤及全屏查看，同时保留 2D SVG 简洁图切换。
- **引用消息自动预取**：`bridge.mjs` 与 `qq-conversation-turn.mjs` 支持首轮自动预载 `quotedMessage` 及引用附图/表情，无需模型额外一轮 `lookup` 调用，群聊连发合批时同步保留前置消息引用 ID，并在 `.env.example` 预留兼容图像生成配置项。
- **跨会话提炼总览与批量补跑**：新增 `GET /api/memory/extraction-summary` 与 `POST /api/memory/extraction/run-all`，支持在面板查看全部会话待提炼队列并一键批量提炼历史未处理记录。
- **记忆卡分类与主题标签**：新增 `kind`（`fact` / `preference` / `event` / `plan` / `relation`）与 `tags` 支持，并在列表卡片上显式标注提炼状态（`manual` / `card` / `scanned` / `pending`）。

### Changed
- **记忆提炼调度与容错**：
  - 未启用固定每日/每周 Token 限额时，不再因历史记录含未知用量（`unreported > 0`）而整日阻塞自动或手动提炼。
  - 新增 15 分钟静默期触发机制（末条待提炼记录后 15 分钟无新消息即触发）与 `5m → 15m → 60m` 短退避重试。
  - `parseExtraction` 自动剥离 Markdown 代码围栏与外围干扰文本；当日剩余字符额度不足整批时自动切片提取可容纳前缀子批。
  - 长期稳定类记忆（`fact` / `preference` / `relation`）采用 `180 × 重要度` 天衰减周期，`event` / `plan` 与旧卡片维持 `60 × 重要度` 天。
- **隐私筛选误杀修复**：移除 `[语音]` 与 `[引用消息]` 的媒体前缀自动拦截，使其正常走内容规则筛选。

## [0.1.9] - 2026-12-03

### Added
- SnowLuma v2.4.2 浅灰紫磨砂风重构、56px 极窄悬停展开导航栏、浅/深/跟随系统三态切换与 6 大功能模块。
- 概览页一键启停流水线（SnowLuma → 角色绑定语音引擎 → QQ 桥接）与 `/api/snowluma/stop`。
- 数据目录 `.env` 环境变量统一加载（含 `.env.example`），脱敏本机个人路径配置。

### Fixed
- 修复 Windows 下托管启动 SnowLuma 弹出终端黑窗的问题。
- 新增 OneBot WebSocket 断线自动退避重连、存储锁占锁 PID 存活恢复，以及轻量人设快照与自动存档数量上限保护。
