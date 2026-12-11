# dsh-cloud-worker

English | [简体中文](./README.zh.md)

> **Runtime:** Node.js `>= 22.19.0` · **Container:** `node:22-alpine` (`--read-only` / `512m` ready) · **Protocol:** [HTTP/NDJSON SPI v1](./docs/SPI-CONTRACT.md) · **Upstream:** [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) `@60adb241a6`

A standardized, business-neutral, headless cloud Agent Worker runtime built on a minimal [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) Cordis kernel — **zero `dsh-base`, zero local filesystem, zero Shell/PTY, zero SQLite** — designed as a containerized execution engine for multi-tenant backend control planes.

## Architecture

`dsh-cloud-worker` runs as a diskless, memory-bounded execution engine. Your control plane (Java/Spring Boot, Go, Node.js, Python, etc.) owns authentication, persistence, LLM routing, business tools, and billing, while the worker handles the DSH agent loop, streaming, compaction, and tool orchestration.

```mermaid
flowchart LR
    CP["Control Plane (Java / Go / Node / Python)"]
    W["dsh-cloud-worker (Read-Only Container, :3100)"]

    CP -- "POST /internal/v1/turns (NDJSON) & cancel" --> W
    W -- "Sessions, Events, Leases, Proposals" --> P["PERSISTENCE_BASE_URL"]
    W -- "OpenAI-Compatible SSE /v1/chat/completions" --> L["LLM_PROXY_BASE_URL"]
    W -- "Streamable HTTP MCP tools/list & tools/call" --> M["delegatedAuth.mcpEndpoint"]
    W -- "Progressive Disclosure SKILL.md & Resources" --> S["SKILLS_BASE_URL (optional)"]
    W -- "Scoped Virtual Workspace /workspace & /session" --> V["VFS_BASE_URL (optional)"]
    W -- "Rolling Delegated JWT Renewal" --> R["tokenRefreshUrl (optional)"]
```

## Key Features

- **Minimal Read-Only Container**: Built on `node:22-alpine`. At build time, `scripts/stage-runtime.mjs` resolves and packages only the real runtime closure (~32 packages). Runs safely with `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges:true`, and a `512m` memory limit under the non-root `node` user.
- **Multi-Tenant Isolation & Operational Resilience**:
  - Fail-closed `tenantId` enforcement on every turn; cross-tenant live handle reuse or cancellation returns `403 TENANT_MISMATCH`.
  - Fail-closed `WORKER_INTERNAL_SECRET` at startup (explicit `ALLOW_INSECURE_NO_SECRET=true` required for local no-secret debugging), with optional `WORKER_INTERNAL_SECONDARY_SECRET` for zero-downtime key rotation.
  - Same-session concurrency guard (`409 SESSION_BUSY`), 1 MiB request body cap (`413 PAYLOAD_TOO_LARGE`), 3s lease heartbeat renewal with self-abort on `LEASE_LOST`, remote cooperative cancel (`cancelled_remotely`), 60s idle handle eviction, 25s `SIGTERM` graceful draining, and aggregated `usage` (`inputTokens`, `outputTokens`, `totalTokens`, `steps`, `toolCalls`) on `turn_ended`.
- **Zero Provider Keys & Dynamic Scoped MCP Tooling**:
  - All LLM calls flow through `cloud-proxy` to the control plane's internal proxy; no upstream provider API keys are ever stored in the container.
  - Business tools are dynamically discovered and invoked per turn via Streamable HTTP MCP (`delegatedAuth.mcpEndpoint`), prefixed as `mcp__<prefix>__<rawName>` (default `cloud`, overridable via `MCP_TOOL_PREFIX` or `delegatedAuth.mcpToolPrefix`), forwarding `X-Tenant-Id`, `X-Agent-Session-Id`, `X-Agent-Turn-Id`, `X-Request-Id`, and `X-Allowed-Domains`.
- **Streaming Reasoning & Structured Multi-Step Tool Protocol**:
  - Real-time `reasoning_delta` streaming (from `delta.reasoning_content` / `delta.reasoning`) alongside `text_delta` and `tool_call`.
  - Structured multi-step tool history preservation (`assistant.tool_calls` and paired `tool.tool_call_id` / `name`) with defensive fallback for orphaned or unclosed history across compaction boundaries.
  - Observable `tool_result` frames carrying exact `callId`, `name`, `isError`, `durationMs`, and a sanitized plain-text `summary` (<= 300 chars).
- **Generative UI Sideband & Turn-Level UI Context**:
  - MCP `_meta.dshPresentation` (alias `_meta.presentation`, <= 16 KiB, inline > 2 KiB base64 data URIs rejected fail-closed) is stripped from LLM context and persisted natively via DSH `output.presentationMeta` for both real-time NDJSON streaming and cold-resume replay.
  - MCP `_meta.dshControl` (strictly guarded by `isError !== true`) supports lightweight `uiCommands` (`ui_command` frames, <= 8 items / <= 4 KiB), `proposal` (`approval_required` frames), and `concludeTurn: true` to pause cleanly without an extra LLM round-trip.
  - Optional turn-level `uiState` (validated plain JSON object <= 8 KiB; `400 INVALID_UI_STATE` on violation) injected deterministically as `<ui_state>...</ui_state>`.
- **Cloud Read-Only Skill Progressive Disclosure**:
  - Turns pass only a lightweight `availableSkills` manifest; the model fetches `SKILL.md` and allowlisted reference files on demand via `load_skill` / `read_skill_resource`, with zero volume mounts and strict path-traversal guards.
- **Optional Virtual Workspace (VFS) Bridge**:
  - Configuring `VFS_BASE_URL` or `delegatedAuth.vfsBaseUrl` exposes `vfs_ls`, `vfs_stat`, `vfs_read`, `vfs_glob`, `vfs_grep` (with `contextLines` like `grep -C`), plus write/savepoint/undo tools in writable mode (`READ_ONLY` mode automatically hides all write tools) and session-private `/session` storage with `workspaceTaskGuidance`.
- **Rolling Delegated Token Refresh**:
  - Long-running turns proactively renew short-lived delegated JWTs via `delegatedAuth.tokenRefreshUrl` + `tokenExpiresAt`, trigger single-flight refresh on LLM/MCP `401`, and fail-closed (`AUTH_REJECTED`) on control-plane `403`/`409`.

## Repository Structure

```text
├── Dockerfile                       # Multi-stage build packaging minimal runtime closure from vendor/deepseek-harness
├── docker-compose.yml               # Hardened read_only / 512m reference deployment template
├── README.md                        # English documentation (this file)
├── README.zh.md                     # 简体中文文档
├── CHANGELOG.md                     # Version & feature history
├── CONTRIBUTING.md                  # Contributor guidelines & verification gates
├── SECURITY.md                      # Security model, hardening & disclosure policy
├── docs/
│   ├── README.md                    # Documentation index (Chinese)
│   ├── SPI-CONTRACT.md              # Authoritative Control Plane ↔ Worker HTTP/NDJSON SPI contract (v1)
│   ├── LOCAL-DEVELOPMENT.md         # Local integration guide (Docker & Node modes)
│   ├── cloud-demo-test-hooks.md     # Deterministic offline cloud-demo adapter test hooks
│   └── plans/                       # Architecture & protocol enhancement design records
├── scripts/
│   ├── runtime-closure.mjs          # Resolves @deepseek-ai/* and third-party runtime dependency closure
│   ├── link-runtime.mjs             # Links runtime closure into local node_modules for dev/test
│   ├── stage-runtime.mjs            # Packages minimal runtime closure during Docker build
│   └── release.sh                   # Local one-command pipeline: test → build → read-only smoke → push/export
├── src/
│   ├── index.mjs                    # Entrypoint: startCloudWorker()
│   ├── plugins/                     # http-worker, session-http, llm-adapters, tool-bridge, skill-bridge, workspace-vfs, budget-guard
│   └── test/                        # Real DSH kernel integration & unit tests (7 test suites)
└── vendor/deepseek-harness/         # Pinned upstream DSH git submodule
```

## Quick Start

### Prerequisites

- **Node.js** `>= 22.19.0` (with Corepack / `pnpm` enabled for compiling the upstream submodule)
- **Docker** (for container builds, read-only smoke verification, and releases)

### 1. Local Setup & Running Tests

```bash
# Initialize pinned upstream DSH submodule and install its dependencies
git submodule update --init --recursive
corepack enable
(cd vendor/deepseek-harness && pnpm install --frozen-lockfile --ignore-scripts)

# Compile upstream Host libraries (lib/ artifacts required by both tests and Docker build)
(cd vendor/deepseek-harness && pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries)

# Link the minimal runtime closure and run the full real-DSH-kernel test suite
npm run link:runtime
npm test
```

> If you already have a local `deepseek-harness` checkout with compiled host libraries, point directly to it without re-installing:
> `DSH_REPO_ROOT=/absolute/path/to/deepseek-harness npm run link:runtime && npm test`

### 2. Build & Run the Hardened Docker Image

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

Verify health and Prometheus metrics:

```bash
curl -fsS http://127.0.0.1:3100/internal/v1/health
curl -fsS http://127.0.0.1:3100/internal/v1/metrics
```

You can also start the reference template via Docker Compose:

```bash
WORKER_INTERNAL_SECRET=dev-secret docker compose up --build
```

### 3. Local Verification & Release Pipeline (Zero CI Dependency)

`scripts/release.sh` executes the entire verification and delivery pipeline locally: real DSH kernel tests -> `docker build` -> `--read-only` container health & metrics smoke test -> optional registry push or offline tarball export.

```bash
# Test + build + read-only smoke, tagged locally as dsh-cloud-worker:v0.1.0
bash scripts/release.sh v0.1.0

# Push to any container registry (ACR / Volcano CR / Harbor / GHCR / Docker Hub)
IMAGE_REPO=registry.example.com/<namespace>/dsh-cloud-worker \
  bash scripts/release.sh v0.1.0 --push

# Cross-build and push linux/amd64 from Apple Silicon
IMAGE_PLATFORM=linux/amd64 \
IMAGE_REPO=registry.example.com/<namespace>/dsh-cloud-worker \
  bash scripts/release.sh v0.1.0 --push

# Export an offline image archive (dist/*.tar.gz + .sha256) for air-gapped environments
IMAGE_PLATFORM=linux/amd64 bash scripts/release.sh v0.1.0 --export
gzip -dc dist/dsh-cloud-worker-v0.1.0.tar.gz | docker load
```

Release script environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `IMAGE_REPO` | `dsh-cloud-worker` | Container image repository/tag prefix |
| `IMAGE_PLATFORM` | Host architecture | Target platform for `--push` / `--export` (e.g., `linux/amd64`) via `docker buildx` |
| `SMOKE_PORT` | Random free port | Fixed host port for the read-only smoke container |
| `SMOKE_SECRET` | `local-smoke-secret` | `WORKER_INTERNAL_SECRET` used during smoke verification |

`npm run verify:docker` is shorthand for `bash scripts/release.sh dev`; `npm run release` runs `bash scripts/release.sh`.

## Worker Endpoints

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /internal/v1/health` | None (internal probe) | Returns `200 { status: "UP", activeTurns, activeHandles, rssBytes, idleSinceMs }`, or `503 { status: "DRAINING", ... }` during graceful shutdown |
| `GET /internal/v1/metrics` | None (internal scrape) | Prometheus text metrics (`dsh_cloud_worker_active_turns`, `active_handles`, `rss_bytes`, `heap_used_bytes`, `draining`) |
| `POST /internal/v1/turns` | `X-Internal-Worker-Secret` | Creates or resumes a session and runs a turn, streaming `application/x-ndjson` frames |
| `POST /internal/v1/sessions/:id/cancel` | `X-Internal-Worker-Secret` + `X-Tenant-Id` | Cooperatively cancels an active turn and flushes session state (`403 TENANT_MISMATCH` on cross-tenant mismatch) |

For full request/response schemas, NDJSON frame types, and callback SPI specifications, see [docs/SPI-CONTRACT.md](./docs/SPI-CONTRACT.md).

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `WORKER_INTERNAL_SECRET` | *(required)* | Primary shared secret for inbound requests and outbound callbacks (fail-closed if empty) |
| `WORKER_INTERNAL_SECONDARY_SECRET` | `""` | Optional secondary secret accepted on inbound requests for zero-downtime key rotation |
| `ALLOW_INSECURE_NO_SECRET` | `false` | Set `true` only for local no-secret debugging or unit tests |
| `WORKER_HOST` / `WORKER_PORT` | `0.0.0.0` / `3100` | HTTP listener bind address and port |
| `WORKER_ID` | `dsh-cloud-worker-1` | Instance identifier forwarded via `X-Worker-Id` in multi-worker deployments |
| `PERSISTENCE_BASE_URL` | — | Control-plane session, event, lease, and proposal callback base URL |
| `LLM_PROXY_BASE_URL` | — | Control-plane OpenAI-compatible SSE proxy base URL (`{base}/v1/chat/completions`) |
| `SKILLS_BASE_URL` | — | Optional read-only Skill callback base URL (overridable via `delegatedAuth.skillsBaseUrl`) |
| `VFS_BASE_URL` | — | Optional Virtual Workspace VFS callback base URL (overridable via `delegatedAuth.vfsBaseUrl`) |
| `DEFAULT_LLM_PROVIDER` | `cloud-demo` | Default provider (`cloud-proxy` for production; `cloud-demo` for offline deterministic testing) |
| `DEFAULT_LLM_MODEL` | `cloud-scripted-v1` | Default model identifier |
| `MCP_TOOL_PREFIX` | `cloud` | Public MCP tool prefix (`mcp__<prefix>__<rawName>`; overridable per turn) |
| `ENABLE_VIDEO_PROPOSAL_TOOL` | `false` | Registers the optional built-in confirmation proposal tool when `true` |
| `WORKER_PERSONA_PREFIX` | *(built-in)* | Optional system prompt prefix |
| `IDLE_EVICT_MS` | `60000` | Idle session handle eviction timeout (ms) |
| `LEASE_RENEW_INTERVAL_MS` | `3000` | Control-plane lease heartbeat interval (ms) |
| `GRACEFUL_SHUTDOWN_MS` | `25000` | Drain window after receiving `SIGTERM` / `SIGINT` (ms) |
| `MAX_BODY_BYTES` | `1048576` | Maximum `POST /internal/v1/turns` request body size (bytes, default 1 MiB) |
| `MAX_PARALLEL_TOOL_CALLS` | `6` | Maximum concurrent tool executions per agent step |

## Upgrading Upstream DeepSeek Harness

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

## Documentation

> Detailed reference specifications and local development guides are maintained in Chinese under `docs/`.

| Document | Description |
| --- | --- |
| [README.zh.md](./README.zh.md) | 简体中文 README |
| [docs/README.md](./docs/README.md) | Documentation hub and reading guide |
| [docs/SPI-CONTRACT.md](./docs/SPI-CONTRACT.md) | Control Plane ↔ Worker HTTP/NDJSON SPI Contract (v1) |
| [docs/LOCAL-DEVELOPMENT.md](./docs/LOCAL-DEVELOPMENT.md) | Local development & control-plane integration guide (Docker & Node) |
| [docs/cloud-demo-test-hooks.md](./docs/cloud-demo-test-hooks.md) | Deterministic `cloud-demo` adapter test hooks (`[mcp:...]`, `[skill:...]`, `[vfs-plan:...]`, `[reasoning]`) |
| [CHANGELOG.md](./CHANGELOG.md) | Release and feature changelog |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Contributing guidelines, neutrality rules & verification gates |
| [SECURITY.md](./SECURITY.md) | Security architecture, container hardening & vulnerability reporting |

## Acknowledgments

Built on top of the minimal Cordis kernel from [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) (upstream MIT License).
