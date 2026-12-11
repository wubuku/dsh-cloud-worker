# dsh-cloud-worker

[English](./README.md) | 简体中文

> **运行时：** Node.js `>= 22.19.0` · **容器镜像：** `node:22-alpine`（支持 `--read-only` / `512m`） · **协议规范：** [HTTP/NDJSON SPI v1](./docs/SPI-CONTRACT.md) · **上游内核：** [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) `@60adb241a6`

标准化的、业务中立的无头云端 Agent Worker 运行时镜像，基于精简版 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) Cordis 内核构建（**零 `dsh-base`、零本地文件系统、零 Shell/PTY、零 SQLite**），面向多租户后端控制面提供统一的容器化执行底座。

## 架构概览

`dsh-cloud-worker` 作为只读、有界内存的无状态磁盘执行引擎运行。控制面（Java/Spring Boot、Go、Node.js、Python 等任意语言）负责用户鉴权、持久化、模型路由、业务工具与计费；Worker 负责 DSH Agent 循环、流式转发、上下文压缩与工具编排。

```mermaid
flowchart LR
    CP["后端控制面 (Java / Go / Node / Python)"]
    W["dsh-cloud-worker (只读容器, :3100)"]

    CP -- "POST /internal/v1/turns (NDJSON) & cancel" --> W
    W -- "会话 / 事件 / 租约 / 提案" --> P["PERSISTENCE_BASE_URL"]
    W -- "OpenAI 兼容 SSE /v1/chat/completions" --> L["LLM_PROXY_BASE_URL"]
    W -- "Streamable HTTP MCP tools/list & tools/call" --> M["delegatedAuth.mcpEndpoint"]
    W -- "只读 Skill 渐进披露 SKILL.md 与参考资料" --> S["SKILLS_BASE_URL (可选)"]
    W -- "虚拟工作区 VFS /workspace & /session" --> V["VFS_BASE_URL (可选)"]
    W -- "委托令牌滚动续签" --> R["tokenRefreshUrl (可选)"]
```

## 核心特性

- **极简只读容器**：基于 `node:22-alpine`，构建期通过 `scripts/stage-runtime.mjs` 自动推导并仅打包真实运行时闭包（~32 个包）。以非 root `node` 用户运行，原生支持 `--read-only`、`--cap-drop ALL`、`--security-opt no-new-privileges:true` 与 `512m` 内存上限。
- **多租户强隔离与高韧性**：
  - 每次 Turn 强校验 `tenantId`（fail-closed）；跨租户复用 live handle 或跨租户取消会话直接返回 `403 TENANT_MISMATCH`。
  - 启动期默认强制要求 `WORKER_INTERNAL_SECRET`（fail-closed，仅本机调试可显式 `ALLOW_INSECURE_NO_SECRET=true`），并支持 `WORKER_INTERNAL_SECONDARY_SECRET` 实现双密钥零停机轮换。
  - 同会话并发保护（`409 SESSION_BUSY`）、1 MiB 请求体硬上限（`413 PAYLOAD_TOO_LARGE`）、3s 租约心跳续租与失租自中止（`LEASE_LOST`）、远端协作取消（`cancelled_remotely`）、60s 空闲自动驱逐、25s `SIGTERM` 优雅排空；`turn_ended` 帧附带聚合 `usage`（`inputTokens` / `outputTokens` / `totalTokens` / `steps` / `toolCalls`）。
- **零私钥、零业务工具硬编码**：
  - 所有 LLM 请求通过 `cloud-proxy` 走控制面内部代理，容器内不保存任何上游 Provider API Key。
  - 业务工具按 Turn 动态从控制面 Streamable HTTP MCP 发现与调用，公开名格式化为 `mcp__<prefix>__<rawName>`（默认前缀 `cloud`，支持 `MCP_TOOL_PREFIX` 与 Turn 级 `delegatedAuth.mcpToolPrefix` 覆盖），并统一透传 `X-Tenant-Id`、`X-Agent-Session-Id`、`X-Agent-Turn-Id`、`X-Request-Id` 与 `X-Allowed-Domains`。
- **流式思考与结构化多步工具协议**：
  - 支持实时透传 `reasoning_delta` 思考增量（解析上游 `delta.reasoning_content` / `delta.reasoning`），与 `text_delta`、`tool_call` 保持严格到达顺序。
  - 多步工具调用完整保留结构化历史（`assistant.tool_calls` 与配对 `tool.tool_call_id` / `name`），并在压缩/截断边界对孤儿或未闭合工具消息做防御性降级。
  - `tool_result` 帧精确关联前置 `callId`，附带 `name`、`isError`、`durationMs` 及脱敏截断纯文本 `summary`（<= 300 字符）。
- **Generative UI 侧带协议与回合级 UI 上下文**：
  - MCP 返回的 `_meta.dshPresentation`（兼容 `_meta.presentation`，<= 16 KiB，拦截 > 2 KiB 内联 base64 data URI）会在喂给 LLM 前剥离，并通过 DSH 原生 `output.presentationMeta` 持久化到 `tool/result` 事件 `data.meta`，实时流与冷恢复回放完全一致。
  - MCP 返回的 `_meta.dshControl`（严格受 `isError !== true` 守卫）支持轻量前端指令 `uiCommands`（`ui_command` 帧，<= 8 条 / <= 4 KiB）、`proposal`（`approval_required` 帧）以及 `concludeTurn: true` 提前干净暂停 Turn，避免模型无意义空转。
  - 支持可选回合级 `uiState`（普通 JSON 对象 <= 8 KiB，非法或超限直接返回 `400 INVALID_UI_STATE`），以键排序后的 `<ui_state>...</ui_state>` 块确定性注入本轮上下文。
- **原生云端只读 Skill 渐进式披露**：
  - Turn 载荷仅注入轻量 `availableSkills` 摘要，模型按需通过 `load_skill` / `read_skill_resource` 向控制面拉取 `SKILL.md` 与白名单参考资料；Worker 零 Volume 挂载、零路径穿越风险。
- **可选虚拟工作区（VFS）桥接**：
  - 配置 `VFS_BASE_URL` 或 Turn 级 `delegatedAuth.vfsBaseUrl` 后，自动暴露 `vfs_ls`、`vfs_stat`、`vfs_read`、`vfs_glob`、`vfs_grep`（支持类 `grep -C` 的 `contextLines`）及读写模式下的写/存档点/回滚工具；`READ_ONLY` 模式自动隐藏全部写工具；支持会话私有 `/session` 挂载与 `workspaceTaskGuidance` 自引导提示。
- **长 Turn 委托令牌滚动续签**：
  - 支持通过 `delegatedAuth.tokenRefreshUrl` + `tokenExpiresAt` 在长任务中提前续签短时委托 JWT，并在 LLM/MCP 遭遇 `401` 时触发单飞按需刷新；控制面返回 `403`/`409` 时 fail-closed 中止 Turn（`AUTH_REJECTED`）。

## 目录结构

```text
├── Dockerfile                       # 多阶段构建：从 vendor/deepseek-harness 打包最小运行时闭包
├── docker-compose.yml               # 带 read_only / 512m 限制的标准运行模板
├── README.md                        # English README
├── README.zh.md                     # 简体中文文档（本文件）
├── CHANGELOG.md                     # 版本与功能演进记录
├── CONTRIBUTING.md                  # 贡献指南、中立性约束与验证门禁
├── SECURITY.md                      # 安全模型、容器加固与漏洞披露说明
├── docs/
│   ├── README.md                    # 文档索引与阅读指南
│   ├── SPI-CONTRACT.md              # 控制面 ↔ Worker HTTP/NDJSON 协议规范（v1）
│   ├── LOCAL-DEVELOPMENT.md         # 本地开发与控制面联调指南（Docker / Node 模式）
│   ├── cloud-demo-test-hooks.md     # 离线 cloud-demo 确定性测试钩子说明
│   └── plans/                       # 架构演进与协议增强设计归档
├── scripts/
│   ├── runtime-closure.mjs          # 自动推导 @deepseek-ai/* 与第三方依赖闭包
│   ├── link-runtime.mjs             # 本地开发/测试链接至 node_modules
│   ├── stage-runtime.mjs            # Docker 构建期闭包打包
│   └── release.sh                   # 本地一键：单测 → 构建 → read_only 冒烟 → 推送/离线导出
├── src/
│   ├── index.mjs                    # 启动入口 startCloudWorker()
│   ├── plugins/                     # http-worker / session-http / llm-adapters / tool-bridge / skill-bridge / workspace-vfs / budget-guard
│   └── test/                        # 真实 DSH 内核集成测试与单元测试（7 组测试套件）
└── vendor/deepseek-harness/         # 锁定具体 commit SHA 的上游 DSH git submodule
```

## 快速开始

### 环境要求

- **Node.js** `>= 22.19.0`（开启 Corepack / `pnpm`，用于编译上游 submodule）
- **Docker**（用于镜像构建、只读容器冒烟与发布）

### 1. 本地初始化与运行测试

```bash
# 拉取锁定的上游 DSH submodule 并安装其依赖
git submodule update --init --recursive
corepack enable
(cd vendor/deepseek-harness && pnpm install --frozen-lockfile --ignore-scripts)

# 编译上游 Host 库产物（lib/，测试与镜像构建均依赖）
(cd vendor/deepseek-harness && pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries)

# 链接运行闭包并运行全套真实 DSH 内核测试
npm run link:runtime
npm test
```

> 本地若已有编译好的 `deepseek-harness` 检出目录，可直接通过环境变量复用，无需重复安装：
> `DSH_REPO_ROOT=/absolute/path/to/deepseek-harness npm run link:runtime && npm test`

### 2. 构建并运行加固版 Docker 镜像

```bash
docker build -t dsh-cloud-worker:dev .

docker run --rm --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --memory 512m \
  --cpus 1.0 \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  -p 3100:3100 \
  -e WORKER_INTERNAL_SECRET=dev-secret \
  dsh-cloud-worker:dev
```

验证健康检查与 Prometheus 指标：

```bash
curl -fsS http://127.0.0.1:3100/internal/v1/health
curl -fsS http://127.0.0.1:3100/internal/v1/metrics
```

也可直接通过 Docker Compose 启动参考模板：

```bash
WORKER_INTERNAL_SECRET=dev-secret docker compose up --build
```

### 3. 本地一键验证与发布（零 CI 依赖）

全部验证与发布均由本机 `scripts/release.sh` 完成，不依赖任何托管 CI：真实 DSH 内核单测 -> `docker build` -> `--read-only` 容器探活与 metrics 校验 -> 可选推送任意镜像仓库或导出离线包。

```bash
# 最简：跑单测 + 构建 + read_only 冒烟，本地打标为 dsh-cloud-worker:v0.1.0
bash scripts/release.sh v0.1.0

# 推送到自选 Registry（阿里云 ACR / 火山引擎 CR / Harbor / GHCR / Docker Hub 均可）
IMAGE_REPO=registry.example.com/<namespace>/dsh-cloud-worker \
  bash scripts/release.sh v0.1.0 --push

# 推送 linux/amd64（在 Apple Silicon 本机交叉构建）
IMAGE_PLATFORM=linux/amd64 \
IMAGE_REPO=registry.example.com/<namespace>/dsh-cloud-worker \
  bash scripts/release.sh v0.1.0 --push

# 导出离线镜像包（dist/*.tar.gz + .sha256），目标服务器 docker load 即可
IMAGE_PLATFORM=linux/amd64 bash scripts/release.sh v0.1.0 --export
gzip -dc dist/dsh-cloud-worker-v0.1.0.tar.gz | docker load
```

发布脚本可用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `IMAGE_REPO` | `dsh-cloud-worker` | 镜像仓库/标签前缀 |
| `IMAGE_PLATFORM` | 本机架构 | 推送/导出时的目标平台（如 `linux/amd64`），设置后启用 `docker buildx` |
| `SMOKE_PORT` | 随机空闲端口 | 冒烟容器的宿主机端口 |
| `SMOKE_SECRET` | `local-smoke-secret` | 冒烟容器的 `WORKER_INTERNAL_SECRET` |

`npm run verify:docker` 等价于 `bash scripts/release.sh dev`；`npm run release` 等价于不带版本参数的 `bash scripts/release.sh`。

## Worker 暴露端点

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /internal/v1/health` | 无（内网探活） | 返回 `200 { status: "UP", activeTurns, activeHandles, rssBytes, idleSinceMs }`；优雅排空期间返回 `503 { status: "DRAINING", ... }` |
| `GET /internal/v1/metrics` | 无（内网抓取） | Prometheus 文本指标（`dsh_cloud_worker_active_turns`、`active_handles`、`rss_bytes`、`heap_used_bytes`、`draining`） |
| `POST /internal/v1/turns` | `X-Internal-Worker-Secret` | 创建或恢复会话并执行一轮 Turn，响应 `application/x-ndjson` 流式帧 |
| `POST /internal/v1/sessions/:id/cancel` | `X-Internal-Worker-Secret` + `X-Tenant-Id` | 协作取消指定会话当前运行中的 Turn 并刷盘（跨租户返回 `403 TENANT_MISMATCH`） |

完整请求/响应字段、NDJSON 帧协议与回调 SPI 定义详见 [docs/SPI-CONTRACT.md](./docs/SPI-CONTRACT.md)。

## 环境变量配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WORKER_INTERNAL_SECRET` | *（必填）* | 入站校验与出站回调共享主密钥（缺省 fail-closed 拒绝启动） |
| `WORKER_INTERNAL_SECONDARY_SECRET` | `""` | 可选备用密钥，入站同时接受主/备密钥以实现零停机轮换 |
| `ALLOW_INSECURE_NO_SECRET` | `false` | 仅本机无密钥调试或单测可显式设为 `true` |
| `WORKER_HOST` / `WORKER_PORT` | `0.0.0.0` / `3100` | HTTP 监听地址与端口 |
| `WORKER_ID` | `dsh-cloud-worker-1` | 多 Worker 部署时的实例标识（通过 `X-Worker-Id` 透传） |
| `PERSISTENCE_BASE_URL` | — | 控制面会话、事件、租约、提案回调基址 |
| `LLM_PROXY_BASE_URL` | — | 控制面 OpenAI 兼容 SSE 代理基址（调用 `{base}/v1/chat/completions`） |
| `SKILLS_BASE_URL` | — | 可选只读 Skill 回调基址（可由 `delegatedAuth.skillsBaseUrl` 覆盖） |
| `VFS_BASE_URL` | — | 可选虚拟工作区 VFS 回调基址（可由 `delegatedAuth.vfsBaseUrl` 覆盖） |
| `DEFAULT_LLM_PROVIDER` | `cloud-demo` | 默认适配器（生产使用 `cloud-proxy`；离线测试使用 `cloud-demo`） |
| `DEFAULT_LLM_MODEL` | `cloud-scripted-v1` | 默认模型标识 |
| `MCP_TOOL_PREFIX` | `cloud` | MCP 公开工具前缀（`mcp__<prefix>__<rawName>`，支持 Turn 级覆盖） |
| `ENABLE_VIDEO_PROPOSAL_TOOL` | `false` | 是否注册可选内置确认提案工具 |
| `WORKER_PERSONA_PREFIX` | *（内置默认）* | 可选系统提示前缀 |
| `IDLE_EVICT_MS` | `60000` | 空闲会话句柄驱逐超时（毫秒） |
| `LEASE_RENEW_INTERVAL_MS` | `3000` | 控制面租约心跳间隔（毫秒） |
| `GRACEFUL_SHUTDOWN_MS` | `25000` | 收到 `SIGTERM` / `SIGINT` 后的优雅排空窗口（毫秒） |
| `MAX_BODY_BYTES` | `1048576` | `POST /internal/v1/turns` 请求体硬上限（字节，默认 1 MiB） |
| `MAX_PARALLEL_TOOL_CALLS` | `6` | 单步最大并发工具调用数 |

## 升级上游 DeepSeek Harness 内核

```bash
git -C vendor/deepseek-harness fetch origin
git -C vendor/deepseek-harness checkout <target-commit-sha>
(cd vendor/deepseek-harness && pnpm install --frozen-lockfile --ignore-scripts)
(cd vendor/deepseek-harness && pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries)
npm run link:runtime
npm test
git add vendor/deepseek-harness
git commit -m "chore(deps): bump deepseek-harness to <short-sha>"
```

## 文档导航

| 文档 | 说明 |
| --- | --- |
| [README.md](./README.md) | English README |
| [docs/README.md](./docs/README.md) | 完整文档目录与阅读指南 |
| [docs/SPI-CONTRACT.md](./docs/SPI-CONTRACT.md) | 控制面 ↔ Worker HTTP/NDJSON 协议规范（v1） |
| [docs/LOCAL-DEVELOPMENT.md](./docs/LOCAL-DEVELOPMENT.md) | 本地开发与控制面联调指南（Docker / Node 模式） |
| [docs/cloud-demo-test-hooks.md](./docs/cloud-demo-test-hooks.md) | 离线 `cloud-demo` 确定性测试钩子（`[mcp:...]` / `[skill:...]` / `[vfs-plan:...]` / `[reasoning]`） |
| [CHANGELOG.md](./CHANGELOG.md) | 版本与功能变更日志 |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | 贡献规范、业务中立性原则与验证门禁 |
| [SECURITY.md](./SECURITY.md) | 安全架构、容器加固建议与漏洞报告 |

## 致谢

本项目基于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 精简 Cordis 内核构建（上游项目采用 MIT License）。
