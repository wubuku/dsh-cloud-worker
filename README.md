# dsh-cloud-worker

标准化的无头云端 Agent Worker 运行时镜像，基于精简版 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 内核构建（零 `dsh-base`、零本地文件系统/Shell/PTY/SQLite），面向多租户后端控制面提供统一的容器化执行底座。

## 核心特性

- **极简只读容器**：基于 `node:22-alpine`，构建期通过 `scripts/stage-runtime.mjs` 自动推导并打包真实运行时闭包（~32 个包），支持 `--read-only` 根文件系统与 `512m` 内存上限。
- **多租户强隔离与韧性**：
  - 每次 Turn 强校验 `tenantId`（fail-closed）；跨租户复用 live handle 或跨租户取消会话直接返回 `403 TENANT_MISMATCH`；
  - 启动期默认强制要求 `WORKER_INTERNAL_SECRET`（fail-closed，支持 `WORKER_INTERNAL_SECONDARY_SECRET` 双密钥零停机轮换；仅本机调试可显式 `ALLOW_INSECURE_NO_SECRET=true`）；
  - 同会话并发保护（`409 SESSION_BUSY`）、1 MiB 请求体硬上限（`413 PAYLOAD_TOO_LARGE`）；
  - 3s 租约心跳续租、失租自中止（`LEASE_LOST`）、远端协作取消（`cancelled_remotely`）、60s 空闲自动驱逐、25s `SIGTERM` 优雅排空；`turn_ended` 帧附带聚合 `usage`（token / 步数 / 工具调用数）。
- **零私钥、零业务工具硬编码**：
  - 所有 LLM 请求通过 `cloud-proxy` 走控制面内部代理，容器内不保存任何上游 Provider Key；
  - 业务工具按 Turn 动态从控制面 `/mcp` 发现与调用（默认前缀 `cloud`，支持 `MCP_TOOL_PREFIX` 与 Turn 级 `delegatedAuth.mcpToolPrefix` 覆盖，并统一透传 `X-Tenant-Id` / `X-Agent-Session-Id` / `X-Agent-Turn-Id` / `X-Request-Id` / `X-Allowed-Domains`）。
- **原生云端只读 Skill 渐进式披露**：
  - Turn 载荷仅注入轻量 `availableSkills` 摘要，模型按需通过 `load_skill` / `read_skill_resource` 向控制面拉取 `SKILL.md` 与白名单参考资料；Worker 零 Volume 挂载、零路径穿越风险。
- **可选虚拟工作区 VFS 桥接**：
  - 配置 `VFS_BASE_URL` 或 Turn 级 `delegatedAuth.vfsBaseUrl` 后，自动暴露 `vfs_ls` / `vfs_stat` / `vfs_read` / `vfs_glob` / `vfs_grep`（支持 `contextLines` 类 `grep -C` 上下文检索）及读写模式下的写/回滚工具；`READ_ONLY` 模式自动隐藏写工具。
- **长 Turn 委托令牌滚动续签**：
  - 支持通过 `delegatedAuth.tokenRefreshUrl` + `tokenExpiresAt` 在长任务中提前续签短时委托 JWT，并在 LLM/MCP 遭遇 `401` 时触发单飞按需刷新；控制面返回 `403`/`409` 时 fail-closed 中止 Turn（`AUTH_REJECTED`）。

## 目录结构

```text
├── Dockerfile                     # 多阶段构建：从 vendor/deepseek-harness 打包最小运行时闭包
├── docker-compose.yml             # 带 read_only / 512m 限制的标准运行模板
├── scripts/release.sh             # 本地一键：单测 → 构建 → read_only 冒烟 → 推送/离线导出
├── docs/SPI-CONTRACT.md           # 控制面 ↔ Worker HTTP/NDJSON 协议规范
├── scripts/
│   ├── runtime-closure.mjs        # 自动推导 @deepseek-ai/* 与第三方依赖闭包
│   ├── link-runtime.mjs           # 本地开发/测试链接至 node_modules
│   └── stage-runtime.mjs          # Docker 构建期闭包打包
├── src/
│   ├── index.mjs                  # 启动入口 startCloudWorker()
│   ├── plugins/                   # http-worker / session-http / llm-adapters / tool-bridge / skill-bridge / workspace-vfs / budget-guard
│   └── test/worker-smoke.test.mjs # 真实 DSH 内核全套集成测试
└── vendor/deepseek-harness/       # 锁定具体 commit SHA 的上游 DSH git submodule
```

## 快速开始

### 0. 本地与控制面联调

如果要把 Worker 连接到本机 Java 或其他语言控制面，请先阅读
[本地开发与联调指南](./docs/LOCAL-DEVELOPMENT.md)。它覆盖：

- Docker Worker + 非 Docker 控制面；
- Node Worker + 非 Docker 控制面；
- 回调地址、共享密钥、NDJSON 调试与常见故障。

### 1. 本地运行测试

```bash
# 拉取锁定的上游 DSH submodule 并安装其依赖
git submodule update --init --recursive
(cd vendor/deepseek-harness && pnpm install --frozen-lockfile --ignore-scripts)

# 编译上游 Host 库产物（lib/，测试与镜像构建均依赖）
(cd vendor/deepseek-harness && pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries)

# 链接运行闭包并运行全套真实 DSH 内核测试
npm run link:runtime
npm test
```

> 本地若已有现成的 `deepseek-harness` 检出目录，也可以不重复安装，直接通过环境变量指定：
> `DSH_REPO_ROOT=/path/to/deepseek-harness npm run link:runtime && npm test`

### 2. 构建并验证标准化 Docker 镜像

```bash
docker build -t dsh-cloud-worker:dev .

docker run --rm --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --memory 512m \
  -p 3100:3100 \
  -e WORKER_INTERNAL_SECRET=dev-secret \
  dsh-cloud-worker:dev
```

### 3. 本地一键验证与发布（零 CI 依赖）

全部验证与发布均由本机 `scripts/release.sh` 完成，不依赖任何托管 CI：真实 DSH 内核单测 → `docker build` → `--read-only` 容器探活与 metrics 校验 → 可选推送任意镜像仓库或导出离线包。

```bash
# 最简：跑单测 + 构建 + read_only 冒烟，本地打标为 dsh-cloud-worker:v0.1.0
bash scripts/release.sh v0.1.0

# 推送到自选 Registry（阿里云 ACR / 火山引擎 CR / Harbor / Docker Hub 均可）
IMAGE_REPO=registry.cn-hangzhou.aliyuncs.com/<namespace>/dsh-cloud-worker \
  bash scripts/release.sh v0.1.0 --push

# 推送 linux/amd64（在 Apple Silicon 本机交叉构建）
IMAGE_PLATFORM=linux/amd64 \
IMAGE_REPO=cr.cn-beijing.volces.com/<namespace>/dsh-cloud-worker \
  bash scripts/release.sh v0.1.0 --push

# 导出离线镜像包（dist/*.tar.gz + .sha256），目标服务器 docker load 即可
IMAGE_PLATFORM=linux/amd64 bash scripts/release.sh v0.1.0 --export
gzip -dc dist/dsh-cloud-worker-v0.1.0.tar.gz | docker load
```

可用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `IMAGE_REPO` | `dsh-cloud-worker` | 镜像仓库/标签前缀 |
| `IMAGE_PLATFORM` | 本机架构 | 推送/导出时的目标平台，如 `linux/amd64` |
| `SMOKE_PORT` | 随机空闲端口 | 冒烟容器的宿主机端口 |
| `SMOKE_SECRET` | `local-smoke-secret` | 冒烟容器的 `WORKER_INTERNAL_SECRET` |

`npm run verify:docker` 等价于 `bash scripts/release.sh dev`；`npm run release` 等价于不带版本参数的 `bash scripts/release.sh`。

## 升级上游 DeepSeek Harness 内核

```bash
git -C vendor/deepseek-harness fetch origin
git -C vendor/deepseek-harness checkout <target-commit-sha>
(cd vendor/deepseek-harness && pnpm install --frozen-lockfile --ignore-scripts)
npm run link:runtime
npm test
git add vendor/deepseek-harness
git commit -m "chore(deps): bump deepseek-harness to <short-sha>"
```

详细控制面协议见 [docs/SPI-CONTRACT.md](./docs/SPI-CONTRACT.md)。

离线 `cloud-demo` 的确定性测试入口（Skill 渐进披露、确定性 MCP 调度、会话私有 VFS 与
`LLM_PROXY_BASE_URL` 凭据行为）见
[docs/cloud-demo-test-hooks.md](./docs/cloud-demo-test-hooks.md)。
