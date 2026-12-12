# dsh-cloud-worker Control-Plane SPI Contract (v1)

> 返回 [文档中心](./README.md) · [English README](../README.md) · [简体中文 README](../README.zh.md)

本文档定义业务中立的后端控制面（如 Java/Spring Boot、BOS 或其他多租户后端）与标准化 `dsh-cloud-worker` 容器之间的 HTTP/NDJSON 契约。

---

## 1. Worker 暴露的端点

| 方法与路径 | 鉴权 | 说明 |
|---|---|---|
| `GET /internal/v1/health` | 无（内网探活） | 返回 `200 { status: "UP", activeTurns, activeHandles, rssBytes, idleSinceMs }`；优雅排空期间返回 `503 { status: "DRAINING", ... }` |
| `GET /internal/v1/metrics` | 无（内网抓取） | Prometheus 文本指标：`dsh_cloud_worker_active_turns`、`dsh_cloud_worker_active_handles`、`dsh_cloud_worker_rss_bytes`、`dsh_cloud_worker_heap_used_bytes`、`dsh_cloud_worker_draining`、`dsh_cloud_worker_event_loop_lag_p50_ms`、`dsh_cloud_worker_event_loop_lag_p99_ms`、`dsh_cloud_worker_rejected_overload_total`、`dsh_cloud_worker_ephemeral_evictions_total`、`dsh_cloud_worker_llm_proxy_inflight`、`dsh_cloud_worker_vfs_calls_total` |
| `POST /internal/v1/turns` | `X-Internal-Worker-Secret`（主/备双密钥 fail-closed） | 创建或恢复会话并执行一轮 Turn，响应 `application/x-ndjson` 流式帧 |
| `POST /internal/v1/sessions/:id/cancel` | `X-Internal-Worker-Secret` + 推荐必填 `X-Tenant-Id` | 协作取消指定会话当前运行中的 Turn 并刷盘；携带 `X-Tenant-Id` 与会话归属租户不匹配时返回 `403 TENANT_MISMATCH` 且不中断会话（未传头暂保留兼容并输出 deprecation 日志，下一 minor 计划收紧为强必填） |

> **启动期密钥 fail-closed 与双密钥轮换**：默认要求配置 `WORKER_INTERNAL_SECRET`（缺失直接拒绝启动；仅本机开发/单测可显式设置 `ALLOW_INSECURE_NO_SECRET=true`）。支持可选 `WORKER_INTERNAL_SECONDARY_SECRET` 实现零停机轮换：入站请求匹配主/备任一密钥即放行，出站反向回调始终使用主密钥。

### 1.1 `POST /internal/v1/turns` 请求体

```json
{
  "tenantId": "tenant-1",
  "userId": "user-1",
  "projectId": "proj-001",
  "sessionId": "ags_xxx",
  "turnId": "trn_xxx",
  "preset": "default",
  "permissionMode": "request_approval",
  "enableVideoProposalTool": false,
  "provider": "cloud-proxy",
  "model": "public-model-id",
  "prompt": { "text": "帮我按规范检查并整理当前工作区资料" },
  "uiState": {
    "route": "/projects/proj-001/storyboard",
    "selectedIds": ["panel-01"]
  },
  "budget": { "maxSteps": 12, "maxToolCalls": 24, "maxWallClockMs": 120000 },
  "workspaceTaskGuidance": {
    "planPaths": ["/session/plan.md", "/session/progress.md"],
    "offloadRoot": "/session/offload",
    "resumeAfterCompaction": "Read /session/plan.md before continuing.",
    "projectDraftRoot": "/workspace"
  },
  "availableSkills": [
    {
      "slug": "example-workflow-skill",
      "version": "1.0.0",
      "description": "面向特定工作流的只读参考技能摘要。",
      "whenToUse": "当用户请求执行该工作流或查阅对应规范时使用。",
      "resources": ["references/rules.md", "references/grammar.md"]
    }
  ],
  "delegatedAuth": {
    "mcpEndpoint": "http://api-server:8080/mcp",
    "mcpToken": "<short-lived delegated JWT>",
    "mcpToolPrefix": "cloud",
    "allowedDomains": ["domain_a", "domain_b"],
    "llmProxyUrl": "http://api-server:8080/internal/agent/llm",
    "llmToken": "<delegated token>",
    "skillsBaseUrl": "http://api-server:8080/internal/agent",
    "vfsBaseUrl": "http://api-server:8080/internal/agent/dsh",
    "tokenRefreshUrl": "http://api-server:8080/internal/agent/dsh/sessions/ags_xxx/token/refresh",
    "tokenExpiresAt": "2026-12-06T18:03:00Z"
  }
}
```

- `ephemeral`（可选布尔，默认 `false`）：为 `true` 时启用纯内存瞬态会话（零持久化 HTTP 调用、零 3s 租约心跳），Turn 结束后立即驱逐句柄释放内存，适合高并发批处理/流水线单轮推理。
- `disableMcp`（可选布尔，默认 `false`，也支持放在 `delegatedAuth.disableMcp`）：为 `true` 时跳过 MCP `tools/list` 与工具注册，仅保留所需只读 VFS / Skill 工具面。
- `disableSkills`（可选布尔，默认 `false`，也支持放在 `delegatedAuth.disableSkills`）：为 `true` 时跳过 `load_skill` / `read_skill_resource` 注册，进一步精简批量只读推理的工具 Schema 体积。
- `permissionMode`（可选字符串）：支持 `request_approval`、`READ_ONLY`（保留既有 7 工具兼容）与 `strict_read_only`（严格只读，仅注册 `vfs_ls`/`vfs_stat`/`vfs_read`/`vfs_glob`/`vfs_grep` 5 个工具）。
- `vfsConfig`（可选普通 JSON 对象，非法返回 `400 INVALID_VFS_CONFIG`）：
  - `strictReadOnly`（布尔）：等价于 `strict_read_only` 模式；
  - `readableRoots`（字符串数组，兼容 `allowedRoots`）：按安全白名单（`/workspace`、`/session`、`/context`、`/skills`、`/skills/platform`、`/fork`）声明可读挂载根；
  - `reminderMode`（`'standard'` | `'readonly_reasoning'` | `'none'`）：控制工作区系统提醒样式。
- `llmOptions`（可选普通 JSON 对象，非法返回 `400 INVALID_LLM_OPTIONS`）：透传至 `cloud-proxy` 上游 OpenAI 兼容网关的推理参数，支持 `systemPrompt`、`temperature`、`topP`、`maxTokens`、`reasoningEffort`、`thinkingControl`、`responseFormat`、`applyResponseFormatWithTools`（默认有工具时不附带 `response_format`，在无工具收敛步自动附带）。
- `budget`（可选对象）：除 `maxSteps`、`maxToolCalls`、`maxWallClockMs` 外，新增 `maxToolResultChars`（单次 VFS 输出截断上限）、`maxTotalToolResultChars`（整轮工具输出字符总上限）、`finalConvergenceOnBudgetExhausted`（默认 `false`；为 `true` 时在最终允许步或预算耗尽时注入 `<FINAL_ANSWER_REMINDER>`、剥离 `tools` 并附带 `response_format` 强制收敛输出）与 `convergencePrompt`。
- `uiState`（可选 JSON 对象，≤ 8 KiB）：当前前端只读界面上下文快照（如路由、选中对象、当前面板）。Worker 会在进入流式响应前 fail-closed 校验类型与大小（非普通对象或超限返回 HTTP `400 INVALID_UI_STATE`），并以规范化自然语言环境上下文块注入本轮用户消息（与 `workspaceTaskGuidance`、`availableSkills` 提醒并列）。
- `enableVideoProposalTool`（可选布尔）：是否在本会话中注册高成本视频确认提案工具 `propose_video_generation`，未传时回退环境变量 `ENABLE_VIDEO_PROPOSAL_TOOL`（默认 `false`，不注册）。
- `delegatedAuth.mcpToolPrefix`（可选字符串）：覆盖本次 Turn 的 MCP 公开工具前缀（格式化为 `mcp__<prefix>__<rawName>`），未传时回退 `MCP_TOOL_PREFIX`（默认 `cloud`）。同会话切换前缀、`enableVideoProposalTool`、`permissionMode`、`vfsBaseUrl`、`disableMcp`、`ephemeral` 或 `vfsConfig` 时，Worker 自动驱逐并重建句柄防止工具集串味。

### 1.2 NDJSON 响应帧

每行一个 JSON 对象：
- `{ "type": "turn_started", "sessionId", "seq" }`
- `{ "type": "reasoning_delta", "delta" }`（可选思考过程实时增量，旧控制面可按未知帧安全忽略）
- `{ "type": "text_delta", "delta" }`
- `{ "type": "tool_call", "seq", "callId", "name", "args" }`
- `{ "type": "ui_command", "callId", "name", "command", "args?" }`（可选轻量前端联动指令，来自成功 MCP 工具响应的 `_meta.dshControl.uiCommands`，在对应 `tool_result` 之前输出；单次调用最多 8 条且总序列化字节 ≤ 4 KiB）
- `{ "type": "tool_result", "seq", "callId", "name?", "isError", "durationMs?", "summary?", "presentation?", "presentationTruncated?" }`（`callId` 与前置 `tool_call.callId` 严格对应；`summary` 为仅提取纯文本块并截断至 ≤ 300 字符的摘要，不含二进制/图片字节；`presentation` 为经清洗且 ≤ 16 KiB 的结构化展示元数据，同步落盘在 DSH `tool/result` 事件 `data.meta` 中用于会话回放；超限或含 > 2 KiB 内联 base64 data URI 时不输出 `presentation` 而置 `presentationTruncated: true`）
- `{ "type": "approval_required", "proposal": { ... } }`
- `{ "type": "turn_ended", "sessionId", "seq", "reason", "lastDurableSeq", "proposals", "usage": { "inputTokens", "outputTokens", "totalTokens", "steps", "toolCalls" } }`（常见 `reason`：`completed`、`cancelled_remotely`、`wall_clock_timeout`、`worker_draining`）
- `{ "type": "turn_error", "sessionId", "code", "message" }`（如 `INVALID_UI_STATE`、`LEASE_LOST`、`AUTH_REJECTED`、`WORKER_ERROR`）

单次工具触发 Generative UI 侧带时的帧顺序约定：`tool_call` → `ui_command`*（0..8）→ `approval_required`? → `tool_result` → `turn_ended`（含 `proposals`）。

错误 HTTP 状态码：`400`（缺 `tenantId`、`INVALID_UI_STATE`、`INVALID_LLM_OPTIONS` 或 `INVALID_VFS_CONFIG`）、`401`（密钥不匹配）、`403`（`TENANT_MISMATCH`）、`409`（`SESSION_BUSY`）、`413`（超过 `MAX_BODY_BYTES` 1 MiB）、`503`（`WORKER_DRAINING` 或 `WORKER_OVERLOADED` 并附 `Retry-After: 1`，受 `MAX_CONCURRENT_TURNS`/`MAX_ACTIVE_HANDLES` 控制）。

---

## 2. Worker 回调控制面的 SPI

### 2.1 会话持久化与租约（`PERSISTENCE_BASE_URL`）

所有请求附带 `X-Internal-Worker-Secret`、`X-Tenant-Id`、`X-Worker-Id`、`X-Request-Id`：
- `POST /sessions`：创建新会话与写租约，返回 `{ generation, lastSeq }`
- `GET /sessions/:id`：检查会话是否存在，返回 `{ header, lastSeq, revision }` 或 `404`
- `POST /sessions/:id/open`：按 `access`（`write`/`read`）打开会话并推进 fencing `generation`
- `GET /sessions/:id/events?offset=N&limit=M`：按顺序拉取持久化事件用于冷恢复
- `POST /sessions/:id/events`：按 `generation` 追加连续事件批；失租返回 `409`/`412`
- `POST /sessions/:id/renew`：3s 租约心跳续租；返回 `{ renewed, generation, cancelRequested }`（`cancelRequested=true` 触发 Worker 协作自中止；`409`/`412` 触发 `LEASE_LOST` 自中止）
- `POST /sessions/:id/flush`：显式刷盘校验
- `POST /sessions/:id/release`：会话驱逐或排空时释放租约
- `POST /proposals`：持久化 Tier-2 高成本审批提案

### 2.2 统一 LLM 代理（`LLM_PROXY_BASE_URL` 或 `delegatedAuth.llmProxyUrl`）

- `POST /v1/chat/completions`（OpenAI 兼容 SSE 流式协议，携带 `Authorization: Bearer <llmToken>`）
  - 必填回调绑定头：`X-Agent-Session-Id` 与 `X-Agent-Turn-Id`（以及 `X-Tenant-Id`、`X-User-Id`）。
  - 控制面用 `tenantId/userId + sessionId/turnId` 对 ACTIVE Agent Turn lease 做数据库对账；
    mismatch、过期 lease 或缺失绑定头一律拒绝。共享 Worker Secret 只是传输层认证，不是授权依据。

### 2.3 云端只读 Skill 渐进式披露（`SKILLS_BASE_URL` 或 `delegatedAuth.skillsBaseUrl`）

- `POST /sessions/:sessionId/skills/:slug`
  - 请求体：`{ tenantId, userId }`
  - 响应：`{ slug, version, contentHash, body, resources }`（支持包装在 `{ data: ... }` 中）
- `POST /sessions/:sessionId/skills/:slug/resource`
  - 请求体：`{ tenantId, userId, path }`
  - 响应：`{ slug, path, content }`（支持包装在 `{ data: ... }` 中）
  - Worker 侧在发出请求前即拒绝任何未在 `availableSkills` 授权的 `slug` 以及含 `..` / 前导 `/` / 反斜杠的路径。

### 2.4 业务工具执行（`delegatedAuth.mcpEndpoint`）

- 标准 JSON-RPC 2.0 Streamable HTTP MCP：`tools/list` 与 `tools/call`（含 `401` 刷新重试后的二次调用）均统一携带：
  - `Authorization: Bearer <mcpToken>`
  - `X-Tenant-Id`、`X-Agent-Session-Id`、`X-Agent-Turn-Id`、`X-Request-Id`（非空时透传）
  - `X-Allowed-Domains`（`allowedDomains` 非空时以逗号拼接）
- 公开工具名按 `mcp__<prefix>__<rawName>` 格式化，默认前缀 `cloud`，支持 `MCP_TOOL_PREFIX` 与 Turn 级 `delegatedAuth.mcpToolPrefix` 覆盖。
- 若 `tools/call` 返回 `401` 且当前 Turn 配置了滚动续签，Worker 会触发一次单飞按需刷新并重试该次调用。
- **Generative UI 侧带协议（MCP `result._meta`）**：
  - `_meta.dshPresentation`（或兼容别名 `_meta.presentation`，前者优先）：结构化展示载荷（JSON 对象或数组，≤ 16 KiB，禁止含 > 2 KiB 的内联 `data:*;base64,` URI）。Worker 会将其从回传给 LLM 的工具文本中剥离（不污染模型上下文），并通过 DSH 原生 `output.presentationMeta` 绑定到对应 `callId` 的 `tool/result` 事件 `data.meta`（实时 NDJSON 与持久化回放一致，并发工具调用零串扰）。
  - `_meta.dshControl`（仅在 `result.isError !== true` 时生效，fail-closed）：
    - `uiCommands`：轻量前端指令数组 `[{ command, args? }]`（最多 8 条、总计 ≤ 4 KiB），逐条发射为 `ui_command` 帧；
    - `proposal`：非空普通 JSON 对象，发射 `approval_required` 帧并汇总进 `turn_ended.proposals`；
    - `concludeTurn: true`：调用 DSH 原生 `exec.concludeTurn()` 提前干净结束当前 Turn（不再进入下一步 LLM 推理）。
  - 以上三个侧带键在进入模型上下文前均会被剥离；`_meta` 中其他无关业务字段保持原样透传，若剥离后 `_meta` 为空则删除整个 `_meta` 键。

### 2.5 项目虚拟工作区（`VFS_BASE_URL` 或 `delegatedAuth.vfsBaseUrl`）

- 所有请求携带 `X-Internal-Worker-Secret`、`X-Tenant-Id` 与请求体 `{ tenantId, userId }`。
- `POST /sessions/:sessionId/vfs/:op`，其中 `op` 只能是
  `ls | stat | read | write | edit | mkdir | mv | delete | glob | grep | savepoint | undo-preview | undo-apply`。
- 读操作接受 `/workspace`、`/session`、`/context` 与 `/skills/platform`；
  `/context` 与 `/skills/platform` 是控制面投影，始终只读。`/session` 按会话
  ID 硬隔离，控制面负责校验会话归属、租户和 actor。
- 写操作（`write/edit/mkdir/mv/delete/undo-apply/savepoint`）只接受
  `/workspace` 与 `/session`；跨挂载移动（例如 `/session/a.md` 到
  `/workspace/a.md`）由控制面 fail-closed 拒绝。
- `permissionMode=READ_ONLY`（或 `read_only`）时 Worker 不注册任何写工具，只暴露
  `ls/stat/read/glob/grep/savepoint/undo-preview`。
- `vfs_grep` 支持可选非负整数参数 `contextLines`（类 `grep -C`），一次返回匹配行及其前后上下文，避免对大文件额外往返 `vfs_read`。
- 若 Turn 请求携带 `workspaceTaskGuidance`，Worker 会在用户消息前注入对应的只读工作区自引导提示（计划文件路径、卸载目录、压缩后恢复指引等）。
- 写操作与 Undo 必须返回控制面 SSE `workspace.updated`；CAS 冲突返回
  `workspace.undo_conflict`，Worker 不得强制覆盖。

### 2.6 委托令牌滚动续签（`delegatedAuth.tokenRefreshUrl`）

当长任务耗时可能超过短时委托 JWT 的 TTL 时，控制面可在 `delegatedAuth` 中提供 `tokenRefreshUrl` 与 ISO-8601 格式的 `tokenExpiresAt`（同时要求 Turn 携带 `turnId`）：

- **请求**：`POST <tokenRefreshUrl>`，附带请求头：
  - `X-Internal-Worker-Secret`（若 Worker 配置了密钥）
  - `X-Tenant-Id`、`X-Agent-Session-Id`、`X-Agent-Turn-Id`
  - `Authorization: Bearer <当前未过期的委托 JWT>`
- **成功响应**：`200 OK`，JSON 响应体 `{ "token": "<new-jwt>", "expiresAt": "<ISO-8601>" }`（响应体硬上限 1 MiB）。
  - Worker 会同步更新当前 Turn 的 `mcpToken` 与 `llmToken`，并按 `expiresAt - tokenRefreshLeadMs`（默认提前 60s）预约下一次续签。
  - 返回的 `expiresAt` 必须严格晚于 `now + minRefreshDelayMs + tokenRefreshLeadMs`，否则视为无效响应并按瞬时失败退避。
- **失败语义**：
  - `403` / `409` 视为**终态拒绝**（如租约失效、用户安全版本变更或超过 Turn 总墙钟上限）：Worker 立即停止续签、中止当前 Turn、驱逐内存句柄，并输出 `turn_error`（`code: "AUTH_REJECTED"`）。
  - 网络错误、超时（默认 15s）或 `5xx` 视为**瞬时故障**：定时续签指数退避重试（上限 30s），且 LLM 代理与 MCP `tools/call` 收到 `401` 时仍可触发单飞按需刷新。
