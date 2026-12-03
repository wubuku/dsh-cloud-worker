# dsh-cloud-worker Control-Plane SPI Contract (v1)

本文档定义业务中立的后端控制面（如 Java/Spring Boot、BOS 或其他多租户后端）与标准化 `dsh-cloud-worker` 容器之间的 HTTP/NDJSON 契约。

---

## 1. Worker 暴露的端点

| 方法与路径 | 鉴权 | 说明 |
|---|---|---|
| `GET /internal/v1/health` | 无（内网探活） | 返回 `200 { status: "UP", activeTurns, activeHandles, rssBytes, idleSinceMs }`；优雅排空期间返回 `503 { status: "DRAINING", ... }` |
| `GET /internal/v1/metrics` | 无（内网抓取） | Prometheus 文本指标：`dsh_cloud_worker_active_turns`、`dsh_cloud_worker_active_handles`、`dsh_cloud_worker_rss_bytes`、`dsh_cloud_worker_heap_used_bytes`、`dsh_cloud_worker_draining` |
| `POST /internal/v1/turns` | `X-Internal-Worker-Secret` | 创建或恢复会话并执行一轮 Turn，响应 `application/x-ndjson` 流式帧 |
| `POST /internal/v1/sessions/:id/cancel` | `X-Internal-Worker-Secret` | 协作取消指定会话当前运行中的 Turn 并刷盘 |

### 1.1 `POST /internal/v1/turns` 请求体

```json
{
  "tenantId": "tenant-1",
  "userId": "user-1",
  "projectId": "proj-001",
  "sessionId": "ags_xxx",
  "turnId": "trn_xxx",
  "preset": "script_copilot",
  "provider": "cloud-proxy",
  "model": "public-model-id",
  "prompt": { "text": "帮我按短剧节奏整理第 3 集的剪辑批注" },
  "budget": { "maxSteps": 12, "maxToolCalls": 24, "maxWallClockMs": 120000 },
  "availableSkills": [
    {
      "slug": "episode-auto-cut-drama",
      "version": "1.0.0",
      "description": "按短剧/漫剧节奏解读集内分镜与选段批注，编排集级智能剪辑。",
      "whenToUse": "当用户在集页面整理剪辑批注或请求智能剪辑时使用。",
      "resources": ["references/rhythm-rules.md", "references/annotation-grammar.md"]
    }
  ],
  "delegatedAuth": {
    "mcpEndpoint": "http://api-server:8080/mcp",
    "mcpToken": "<120s short-lived delegated JWT>",
    "allowedDomains": ["episode", "storyboard"],
    "llmProxyUrl": "http://api-server:8080/internal/agent/llm",
    "llmToken": "<delegated token>",
    "skillsBaseUrl": "http://api-server:8080/internal/agent",
    "vfsBaseUrl": "http://api-server:8080/internal/agent/dsh"
  }
}
```

### 1.2 NDJSON 响应帧

每行一个 JSON 对象：
- `{ "type": "turn_started", "sessionId", "seq" }`
- `{ "type": "text_delta", "delta" }`
- `{ "type": "tool_call", "seq", "callId", "name", "args" }`
- `{ "type": "tool_result", "seq", "callId", "isError" }`
- `{ "type": "approval_required", "proposal": { ... } }`
- `{ "type": "turn_ended", "sessionId", "seq", "reason", "lastDurableSeq", "proposals" }`
- `{ "type": "turn_error", "sessionId", "code", "message" }`（如 `LEASE_LOST`、`WORKER_ERROR`）

错误 HTTP 状态码：`400`（缺 `tenantId`）、`401`（密钥不匹配）、`403`（`TENANT_MISMATCH`）、`409`（`SESSION_BUSY`）、`413`（超过 `MAX_BODY_BYTES` 1 MiB）、`503`（`WORKER_DRAINING`）。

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
  - 必填回调绑定头：`X-Agent-Session-Id` 与 `X-Agent-Turn-Id`。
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

- 标准 JSON-RPC 2.0 Streamable HTTP MCP：`tools/list` + `tools/call`，携带当前 Turn 的 `Authorization: Bearer <mcpToken>` 与 `X-Allowed-Domains`。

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
- `permissionMode=READ_ONLY` 时 Worker 不注册任何写工具，只暴露
  `ls/stat/read/glob/grep/savepoint/undo-preview`。
- 写操作与 Undo 必须返回控制面 SSE `workspace.updated`；CAS 冲突返回
  `workspace.undo_conflict`，Worker 不得强制覆盖。
