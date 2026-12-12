# Changelog

本文档按时间倒序记录 `dsh-cloud-worker` 的主要功能演进与修复。

## [Unreleased]

### Added
- **高并发批量执行、只读推理与协议加固（W1–W5）**：
  - **并发控制与瞬态会话（W1）**：新增 `MAX_CONCURRENT_TURNS`（默认 `32`）与 `MAX_ACTIVE_HANDLES`（默认 `64`，满载先淘汰最老空闲句柄，再返回 `503 WORKER_OVERLOADED` + `Retry-After: 1`）；支持 Turn 级 `ephemeral: true`（纯内存会话、零持久化 HTTP 与零租约心跳，Turn 结束即释放）；关闭 Node 22 HTTP Server 默认 300s `requestTimeout` 并为 `cloud-proxy` 引入原生 `http`/`https` 长流封装（默认 `LLM_PROXY_TIMEOUT_MS=600000`），避免慢推理模型（>300s）被 `undici` 默认超时中断。
  - **可组合工具面与只读 VFS 增强（W2）**：支持 Turn 级 `disableMcp: true` 跳过 MCP 工具发现与注册；新增 `permissionMode: 'strict_read_only'` / `vfsConfig.strictReadOnly: true`（严格暴露 5 个只读 VFS 工具），支持 `vfsConfig.readableRoots`（安全白名单含 `/workspace`、`/session`、`/context`、`/skills`、`/skills/platform`、`/fork`）与 `vfsConfig.reminderMode`（`standard` / `readonly_reasoning` / `none`）。
  - **LLM 参数透传（W3）**：`POST /internal/v1/turns` 新增可选 `llmOptions`（`systemPrompt`、`temperature`、`topP`、`maxTokens`、`reasoningEffort`、`thinkingControl`、`responseFormat`、`applyResponseFormatWithTools`），由 `cloud-proxy` 透传至上游 OpenAI 兼容网关；非法结构返回 `400 INVALID_LLM_OPTIONS`。
  - **工具结果字符预算与无工具收口（W4）**：`budget` 新增 `maxToolResultChars`、`maxTotalToolResultChars` 与 `finalConvergenceOnBudgetExhausted: true`；单次工具输出超限截断，步数或总字符耗尽时在最终步剥离 `tools` 并附带 `response_format` 强制收敛输出。
  - **句柄缓存键修复与并发可观测性（W5）**：`#ensureHandle` 缓存键纳入 `permissionMode`、`vfsBaseUrl`、`disableMcp`、`ephemeral`、`vfsConfig`；`/internal/v1/metrics` 新增 `event_loop_lag_p50_ms`、`event_loop_lag_p99_ms`、`rejected_overload_total`、`ephemeral_evictions_total`、`llm_proxy_inflight` 与 `vfs_calls_total` 指标；提供 `scripts/stress-concurrent-turns.mjs` 并发与慢流压测脚本。
- **Generative UI 侧带协议与回合级 UI 上下文**（`9df2f8d`、`6a7b3b4`）：
  - 支持 MCP `_meta.dshPresentation`（兼容 `_meta.presentation`）剥离后通过 DSH 原生 `output.presentationMeta` 持久化到 `tool/result` 事件 `data.meta`，实时流与冷恢复回放一致（≤ 16 KiB，拦截 > 2 KiB 内联 base64 data URI）。
  - 支持通用 `_meta.dshControl`（`uiCommands`、`proposal`、`concludeTurn: true`，严格受 `isError !== true` fail-closed 守卫），新增 `ui_command` NDJSON 帧。
  - `POST /internal/v1/turns` 新增可选 `uiState`（普通 JSON 对象 ≤ 8 KiB，非法/超限返回 `400 INVALID_UI_STATE`），以确定性 `<ui_state>` 块注入上下文。
  - `cloud-demo` 新增通用确定性 MCP 派发钩子 `[mcp:<rawToolName>[:<jsonArgs>]]`。
- **流式思考、结构化工具历史与工具结果可观测性**（`3ae4226`）：
  - `cloud-proxy` 解析 `delta.reasoning_content` / `delta.reasoning`，实时输出 `reasoning_delta` NDJSON 帧；`cloud-demo` 新增 `[reasoning]` / `[reasoning:<custom>]` 测试钩子。
  - 出站 LLM 消息完整保留结构化 `assistant.tool_calls` 与配对 `tool.tool_call_id` / `name`，并对压缩/截断边界的孤儿或未闭合工具消息做防御性降级。
  - 修复 `tool_result` 帧缺失 `callId` 的问题，并补齐 `name`、`durationMs` 与截断纯文本 `summary`（≤ 300 字符）。
- **业务中立性与生产安全加固（UP-1..UP-5）**（`86874ce`、`8776c6a`）：
  - 启动期默认强制要求 `WORKER_INTERNAL_SECRET`（fail-closed），新增 `WORKER_INTERNAL_SECONDARY_SECRET` 双密钥零停机轮换与 `ALLOW_INSECURE_NO_SECRET` 显式本地开关。
  - `POST /internal/v1/sessions/:id/cancel` 新增 `X-Tenant-Id` 租户归属校验（跨租户返回 `403 TENANT_MISMATCH`）。
  - `turn_ended` 帧新增聚合 `usage`（`inputTokens`、`outputTokens`、`totalTokens`、`steps`、`toolCalls`）。
  - 移除公开文档中的特定业务产品名称，保持完全业务中立；新增 `MCP_TOOL_PREFIX` 与 Turn 级 `delegatedAuth.mcpToolPrefix`、`enableVideoProposalTool` 配置。
- **委托令牌滚动续签（Wave 6.5）**（`433895f`、`6793a47`、`3e6de12`、`5a19377`、`d66a336`、`d4e1acf`）：
  - 支持 `delegatedAuth.tokenRefreshUrl` + `tokenExpiresAt` 在长 Turn 中提前续签短时委托 JWT，并在 LLM/MCP 遭遇 `401` 时触发单飞按需刷新。
  - 控制面返回 `403`/`409` 时立即中止 Turn 并输出 `turn_error`（`AUTH_REJECTED`）；加固响应体上限、非法过期时间退避与定时器清理。
- **虚拟工作区（VFS）桥接与检索增强**（`44ae195`、`94b9e36`、`255df39`、`c4ae177`、`64bae28`）：
  - 支持 `VFS_BASE_URL` / `delegatedAuth.vfsBaseUrl`，暴露 `vfs_ls` / `vfs_stat` / `vfs_read` / `vfs_glob` / `vfs_grep`（含 `contextLines`）及读写模式写/存档点/回滚工具；`READ_ONLY` 模式自动隐藏写工具。
  - 支持会话私有 `/session` 挂载与 `workspaceTaskGuidance` 自引导提示；拦截 `vfs_glob` 中的 `../.` 与反斜杠路径穿越。
- **文档体系整理**：
  - 新增中英文对照 README（`README.md` / `README.zh.md`）、`docs/README.md` 文档索引、`CHANGELOG.md`、`CONTRIBUTING.md` 与 `SECURITY.md`。

## [0.1.0] - 2026-12-02

### Added
- 初始化标准化无头云端 Agent Worker（`42083a4`），基于精简 DeepSeek Harness（DSH）Cordis 内核（锁定上游 submodule `60adb241a6`），零 `dsh-base` / 本地文件系统 / Shell / PTY / SQLite。
- 实现 HTTP/NDJSON Worker 网关、控制面持久化与租约心跳插件、OpenAI 兼容 `cloud-proxy` 与离线 `cloud-demo` 适配器、Streamable HTTP MCP 工具桥接、只读 Skill 渐进式披露桥接与预算守卫。
- 提供多阶段 `Dockerfile`（`node:22-alpine`，`--read-only` + `512m` 就绪）、`docker-compose.yml` 与本地一键验证/发布流水线 `scripts/release.sh`。
- 补充 `docs/SPI-CONTRACT.md` 与 `docs/LOCAL-DEVELOPMENT.md` 本地联调指南。
