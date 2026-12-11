# dsh-cloud-worker 本地开发与联调指南

> 返回 [文档中心](./README.md) · [English README](../README.md) · [简体中文 README](../README.zh.md)

本文面向要在本机把 **`dsh-cloud-worker`** 与 **控制面** 一起联调的开发者。控制面可以由 Java、Kotlin、Go、Node.js、Python 等任意语言实现；Worker 只通过 HTTP/NDJSON 和回调 HTTP 与其通信，不要求特定 SDK。

文档中的 Java 命令与 Spring Boot 风格示例只是常见控制面示例。请把端口、路径和密钥替换为你自己的控制面实现。

## 1. 联调拓扑

```text
控制面（例如本机 Java 服务，127.0.0.1:8080）
  │
  │  POST /internal/v1/turns
  │  POST /internal/v1/sessions/{id}/cancel
  ▼
dsh-cloud-worker（本机 Node 或 Docker，127.0.0.1:3100）
  │
  ├── PERSISTENCE_BASE_URL          → 控制面会话/事件/租约回调
  ├── LLM_PROXY_BASE_URL            → 控制面 LLM 代理回调
  ├── SKILLS_BASE_URL               → 控制面只读 Skill 回调（可选）
  ├── VFS_BASE_URL                  → 控制面虚拟工作区 VFS 回调（可选）
  ├── delegatedAuth.tokenRefreshUrl → 控制面委托令牌滚动续签（可选）
  └── delegatedAuth.mcpEndpoint     → 控制面 MCP 工具回调
```

协议字段、回调路径、错误码与 NDJSON 帧的权威定义见
[`docs/SPI-CONTRACT.md`](./SPI-CONTRACT.md)。本文只解决“在本机怎么跑、怎么连、怎么调试”。

## 2. 通用约定

### 2.1 端口

| 角色 | 默认示例 | 说明 |
| --- | --- | --- |
| 控制面 | `127.0.0.1:8080` | 你的 Java 或其他语言服务 |
| Worker | `127.0.0.1:3100` | 容器内默认监听 `3100`；宿主机端口可自行映射 |

Docker 模式中，Worker 容器访问宿主机控制面时不要使用 `localhost`。macOS / Windows 使用 `host.docker.internal`；Linux 使用 `--add-host=host.docker.internal:host-gateway` 后同样使用 `host.docker.internal`。

### 2.2 共享密钥

本地也建议设置强随机密钥：

```bash
export DSH_INTERNAL_SECRET="$(openssl rand -hex 32)"
```

Worker 的受保护端点、持久化回调、LLM 回调、Skill 回调与 VFS 回调使用同一个
`WORKER_INTERNAL_SECRET`，通过 `X-Internal-Worker-Secret` 传递。控制面必须用同一值校验。
Worker 启动期默认对空密钥 **fail-closed 拒绝启动**；如需零停机轮换可同时配置 `WORKER_INTERNAL_SECONDARY_SECRET`；仅本机无密钥调试或单测时可显式设置 `ALLOW_INSECURE_NO_SECRET=true`。

不要把 Worker 端口暴露到不受信任网络。`GET /internal/v1/health` 与
`GET /internal/v1/metrics` 当前是本地运维端点，不要求密钥。

### 2.3 常用环境变量

| 变量 | 说明 |
| --- | --- |
| `WORKER_INTERNAL_SECRET` | Worker 与控制面共享的主内部密钥（默认必填，缺省拒绝启动） |
| `WORKER_INTERNAL_SECONDARY_SECRET` | 可选备用内部密钥，用于零停机密钥轮换（入站接受主/备任一密钥，出站回调始终使用主密钥） |
| `ALLOW_INSECURE_NO_SECRET` | 默认 `false`；仅本机无密钥调试或单测可显式设为 `true` |
| `WORKER_PORT` | 容器/进程监听端口，默认 `3100` |
| `WORKER_HOST` | 监听地址，默认 `0.0.0.0`；本机源码调试可设为回环地址 |
| `WORKER_ID` | 多 Worker 部署时的实例标识，默认 `dsh-cloud-worker-1` |
| `PERSISTENCE_BASE_URL` | 控制面会话、事件、租约、提案回调基址 |
| `LLM_PROXY_BASE_URL` | 控制面 LLM 代理基址；Worker 调用 `{base}/v1/chat/completions` |
| `SKILLS_BASE_URL` | 只读 Skill 回调基址；Turn 内可用 `delegatedAuth.skillsBaseUrl` 覆盖 |
| `VFS_BASE_URL` | 虚拟工作区 VFS 回调基址（可选）；Turn 内可用 `delegatedAuth.vfsBaseUrl` 覆盖 |
| `DEFAULT_LLM_PROVIDER` | `cloud-proxy` 使用控制面代理；`cloud-demo` 使用离线确定性适配器 |
| `DEFAULT_LLM_MODEL` | 默认模型标识 |
| `MCP_TOOL_PREFIX` | MCP 公开工具前缀，默认 `cloud`；Turn 内可用 `delegatedAuth.mcpToolPrefix` 覆盖 |
| `ENABLE_VIDEO_PROPOSAL_TOOL` | 默认 `false`；仅在需要内置视频确认提案工具时设为 `true`（也可由 Turn 载荷 `enableVideoProposalTool` 覆盖） |
| `IDLE_EVICT_MS` | 空闲会话驱逐间隔，默认 `60000` |
| `LEASE_RENEW_INTERVAL_MS` | 租约心跳间隔，默认 `3000` |
| `GRACEFUL_SHUTDOWN_MS` | 收到 `SIGTERM` 后的排空窗口，默认 `25000` |
| `MAX_BODY_BYTES` | Turn 请求体上限，默认 1 MiB |
| `MAX_PARALLEL_TOOL_CALLS` | 单轮最大并行工具调用，默认 `6` |
| `WORKER_PERSONA_PREFIX` | 可选系统提示前缀 |

## 3. 控制面需要准备什么

一个可联调的控制面至少要实现：

1. **Worker 入口调用方**：向 Worker 发送 `POST /internal/v1/turns`，并消费 NDJSON 响应。
2. **持久化回调**：实现 `PERSISTENCE_BASE_URL` 指向的会话、事件、租约和提案接口。
3. **LLM 代理回调**：在 `LLM_PROXY_BASE_URL` 或 Turn 级
   `delegatedAuth.llmProxyUrl` 上提供 OpenAI-compatible streaming
   `POST /v1/chat/completions`。
4. **可选 Skill 回调**：如需只读 Skill，实现 `SKILLS_BASE_URL` 指向的加载接口。
5. **可选 VFS 回调**：如需虚拟工作区工具（`vfs_*`），实现 `VFS_BASE_URL` 或 `delegatedAuth.vfsBaseUrl` 指向的 `/sessions/:sessionId/vfs/:op` 接口。
6. **可选委托令牌滚动续签**：若长任务耗时可能超过短时委托 JWT 的 TTL，在 `delegatedAuth` 中下发 `tokenRefreshUrl` 与 `tokenExpiresAt`。
7. **可选 MCP 回调**：在 Turn 的 `delegatedAuth.mcpEndpoint` 提供 Streamable HTTP
   MCP `tools/list` / `tools/call`。

以下示例假设你的控制面路径是：

```text
http://127.0.0.1:8080/control-plane/dsh/persistence
http://127.0.0.1:8080/control-plane/dsh/llm
http://127.0.0.1:8080/control-plane/dsh/skills
http://127.0.0.1:8080/control-plane/mcp
```

请替换为你自己的真实路径。

## 4. Java 控制面先启动

以下只是示例。只要 Java 服务能监听端口并实现 SPI 回调即可：

```bash
cd /path/to/your-java-control-plane
export DSH_INTERNAL_SECRET="$(openssl rand -hex 32)"

# Spring Boot 示例
./mvnw spring-boot:run -Dspring-boot.run.arguments="--server.port=8080"
```

确认控制面已经监听：

```bash
curl -fsS http://127.0.0.1:8080/actuator/health
```

如果你的控制面没有 Actuator，请换成自己的健康检查接口。Docker 模式下还要确认 Java 服务监听的是 Docker 可访问的地址；只绑定到某个回环地址时，容器可能无法连到宿主机端口。

## 5. 方式 A：Docker Worker + 非 Docker Java

适合验证生产镜像、只读文件系统、资源限制和容器网络。

### 5.1 构建 Worker 镜像

```bash
cd /path/to/dsh-cloud-worker
docker build -t dsh-cloud-worker:dev .
```

### 5.2 启动容器

macOS / Windows / Docker Desktop：

```bash
docker run --rm --name dsh-cloud-worker \
  -p 3100:3100 \
  -e WORKER_INTERNAL_SECRET="$DSH_INTERNAL_SECRET" \
  -e WORKER_PORT=3100 \
  -e WORKER_ID=local-dsh-worker-1 \
  -e PERSISTENCE_BASE_URL='http://host.docker.internal:8080/control-plane/dsh/persistence' \
  -e LLM_PROXY_BASE_URL='http://host.docker.internal:8080/control-plane/dsh/llm' \
  -e SKILLS_BASE_URL='http://host.docker.internal:8080/control-plane/dsh/skills' \
  -e DEFAULT_LLM_PROVIDER=cloud-proxy \
  -e DEFAULT_LLM_MODEL=default \
  dsh-cloud-worker:dev
```

Linux 追加 `--add-host=host.docker.internal:host-gateway`：

```bash
docker run --rm --name dsh-cloud-worker \
  --add-host=host.docker.internal:host-gateway \
  -p 3100:3100 \
  -e WORKER_INTERNAL_SECRET="$DSH_INTERNAL_SECRET" \
  -e PERSISTENCE_BASE_URL='http://host.docker.internal:8080/control-plane/dsh/persistence' \
  -e LLM_PROXY_BASE_URL='http://host.docker.internal:8080/control-plane/dsh/llm' \
  -e SKILLS_BASE_URL='http://host.docker.internal:8080/control-plane/dsh/skills' \
  -e DEFAULT_LLM_PROVIDER=cloud-proxy \
  dsh-cloud-worker:dev
```

要复现发布镜像约束，可追加：

```bash
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --memory 512m \
  --cpus 1.0 \
  --cap-drop ALL \
  --security-opt no-new-privileges:true
```

### 5.3 健康检查

```bash
curl -fsS http://127.0.0.1:3100/internal/v1/health
curl -fsS http://127.0.0.1:3100/internal/v1/metrics
```

期望健康响应包含：

```json
{"status":"UP","activeTurns":0,"activeHandles":0}
```

### 5.4 查看容器日志

```bash
docker logs -f dsh-cloud-worker
```

启动成功时应有：

```text
[dsh-cloud-worker] listening on http://0.0.0.0:3100
```

## 6. 方式 B：Node Worker + 非 Docker Java

适合调试 Worker 源码、加断点、看调用栈和快速改插件。

### 6.1 准备源码模式依赖

```bash
cd /path/to/dsh-cloud-worker
git submodule update --init --recursive
corepack enable

(
  cd vendor/deepseek-harness &&
  pnpm install --frozen-lockfile --ignore-scripts
)

(
  cd vendor/deepseek-harness &&
  pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries
)

npm run link:runtime
npm test
```

如果本机已有另一份 `deepseek-harness` 检出，可用：

```bash
DSH_REPO_ROOT=/absolute/path/to/deepseek-harness npm run link:runtime
```

### 6.2 启动 Node Worker

Node 模式中 Worker 和 Java 都在宿主机，因此回调直接使用 `127.0.0.1`：

```bash
export WORKER_INTERNAL_SECRET="$DSH_INTERNAL_SECRET"
export WORKER_HOST=127.0.0.1
export WORKER_PORT=3100
export WORKER_ID=local-dsh-worker-1
export PERSISTENCE_BASE_URL='http://127.0.0.1:8080/control-plane/dsh/persistence'
export LLM_PROXY_BASE_URL='http://127.0.0.1:8080/control-plane/dsh/llm'
export SKILLS_BASE_URL='http://127.0.0.1:8080/control-plane/dsh/skills'
export DEFAULT_LLM_PROVIDER=cloud-proxy
export DEFAULT_LLM_MODEL=default

npm start
```

启动成功后检查：

```bash
curl -fsS http://127.0.0.1:3100/internal/v1/health
```

### 6.3 调试 Worker 源码

不要使用 `npm start`，改为：

```bash
node --inspect=127.0.0.1:9229 src/index.mjs
```

或在第一行暂停：

```bash
node --inspect-brk=127.0.0.1:9229 src/index.mjs
```

然后在 Chrome 打开 `chrome://inspect`，连接 `127.0.0.1:9229`。可在
`src/plugins/http-worker.mjs`、`src/plugins/session-http.mjs`、
`src/plugins/llm-adapters.mjs` 等处下断点。

## 7. 发起一次 Turn

Worker 的控制客户端不限定语言。以下 JSON 保存为 `turn.json`：

```json
{
  "tenantId": "local-tenant",
  "userId": "local-user",
  "sessionId": "local-session-001",
  "provider": "cloud-proxy",
  "model": "default",
  "prompt": {
    "text": "Smoke test: reply with OK."
  },
  "delegatedAuth": {
    "mcpEndpoint": "http://127.0.0.1:8080/control-plane/mcp",
    "mcpToken": "short-lived-token",
    "allowedDomains": [],
    "llmProxyUrl": "http://127.0.0.1:8080/control-plane/dsh/llm",
    "llmToken": "short-lived-token",
    "skillsBaseUrl": "http://127.0.0.1:8080/control-plane/dsh/skills"
  }
}
```

Docker 模式下，`delegatedAuth` 中的 URL 是 **Worker 容器视角**的地址；如果 Java 控制面在宿主机，应改为 `http://host.docker.internal:8080/...`。`LLM_PROXY_BASE_URL` / `SKILLS_BASE_URL` / `VFS_BASE_URL` 静态变量同样如此。如需在本次 Turn 启用虚拟工作区或长任务令牌滚动续签，可在 `delegatedAuth` 中追加 `vfsBaseUrl`、`tokenRefreshUrl` 与 `tokenExpiresAt`（同时在顶层传入 `turnId`，详参 `docs/SPI-CONTRACT.md` §2.5–§2.6）。

发送并流式读取 NDJSON：

```bash
curl -N \
  -X POST 'http://127.0.0.1:3100/internal/v1/turns' \
  -H 'Content-Type: application/json' \
  -H "X-Internal-Worker-Secret: $DSH_INTERNAL_SECRET" \
  --data-binary @turn.json
```

### 7.1 Java HttpClient 示例

这只是示例；Go、Python、Rust、Node.js 等都可以按同一 HTTP 协议调用：

```java
HttpClient client = HttpClient.newHttpClient();
HttpRequest request = HttpRequest.newBuilder()
    .uri(URI.create("http://127.0.0.1:3100/internal/v1/turns"))
    .header("Content-Type", "application/json")
    .header("X-Internal-Worker-Secret", System.getenv("DSH_INTERNAL_SECRET"))
    .POST(HttpRequest.BodyPublishers.ofFile(Path.of("turn.json")))
    .build();

HttpResponse<Stream<String>> response =
    client.send(request, HttpResponse.BodyHandlers.ofLines());

response.body().forEach(System.out::println);
```

每一行都是一个 JSON 帧。不要假设帧数量；按 `type` 处理
`turn_started`、`reasoning_delta`、`text_delta`、`tool_call`、`ui_command`、`tool_result`、
`approval_required`、`turn_ended`、`turn_error`（对未知帧类型应安全忽略以保持向前兼容）。

### 7.2 协作取消

```bash
curl -X POST \
  'http://127.0.0.1:3100/internal/v1/sessions/local-session-001/cancel' \
  -H "X-Internal-Worker-Secret: $DSH_INTERNAL_SECRET"
```

## 8. 离线确定性测试

不接真实 LLM 供应商时，可设置：

```bash
export DEFAULT_LLM_PROVIDER=cloud-demo
```

`cloud-demo` 不调用外部模型，适合验证 Worker 状态机、Skill 分发、MCP 调用帧和 Turn 生命周期。可用意图见 [`docs/cloud-demo-test-hooks.md`](./cloud-demo-test-hooks.md)。

注意：`cloud-demo` 仍需要控制面持久化回调；如果 Turn 触发 MCP 或 Skill 意图，也需要对应回调实现。

## 9. 调试清单

| 检查 | 命令 / 位置 |
| --- | --- |
| Worker 是否监听 | `curl http://127.0.0.1:3100/internal/v1/health` |
| 容器日志 | `docker logs -f dsh-cloud-worker` |
| Node 调试器 | `node --inspect=127.0.0.1:9229 src/index.mjs` |
| 控制面是否收到回调 | 在 Java 持久化 / LLM / Skill / MCP handler 打日志或断点 |
| 回调头 | 检查 `X-Internal-Worker-Secret`、`X-Tenant-Id`、`X-Worker-Id`、`X-Request-Id` |
| Turn 帧顺序 | 用 `curl -N` 直接观察 NDJSON |
| 指标 | `curl http://127.0.0.1:3100/internal/v1/metrics` |
| 优雅停止 | 对进程发 `SIGTERM`，等待排空日志 |

## 10. 常见问题

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| Worker 返回 `401 unauthorized internal worker call` | 客户端未带密钥，或与控制面配置不一致 | 所有进程使用同一个 `WORKER_INTERNAL_SECRET` |
| Docker 模式回调 `connect ECONNREFUSED` | 容器内访问了 `localhost` | 改为 `host.docker.internal`；Linux 加 host-gateway 映射 |
| 控制面收不到 Docker 回调 | Java 只监听 `127.0.0.1`，宿主机端口未暴露给 Docker | 让服务监听 Docker 可达地址，或调整代理/端口映射 |
| LLM 报 provider error | LLM 代理没有实现 SSE、路径多了/少了 `/v1/chat/completions`，或密钥校验失败 | 用 `curl -N` 直接调用 Java LLM 回调核对 |
| 冷恢复失败 | 持久化事件不连续、`generation` 不一致，或租约已易主 | 对照 SPI 契约检查事件 `seq` 与 fencing generation |
| `409 SESSION_BUSY` | 同一会话已有活跃 Turn | 等待结束，或调用协作取消 |
| `403 TENANT_MISMATCH` | 复用了属于其他租户的 live handle | 每次调用携带正确的 `tenantId`，不要跨租户复用会话 |
| `413 PAYLOAD_TOO_LARGE` | Turn 请求超过 1 MiB | 缩减 Turn 载荷，或显式调整 `MAX_BODY_BYTES` |
| Node 源码启动找不到 `@deepseek-ai/*` | 上游 submodule 未编译或未链接 | 重新执行第 6.1 节，然后 `npm run link:runtime` |

## 11. 停止与清理

前台进程用 `Ctrl+C`；容器可：

```bash
docker stop dsh-cloud-worker
docker rm dsh-cloud-worker
```

Worker 会先进入排空状态，等待活跃 Turn 结束，再释放控制面租约。不要用强制 `kill -9` 作为常规停止方式，否则控制面需要依赖租约超时和恢复逻辑清理状态。
