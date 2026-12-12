/**
 * Thin Internal HTTP + NDJSON Cordis Worker Gateway (`dsh-cloud-http-worker`).
 *
 * Production-hardened endpoints:
 * - POST /internal/v1/turns                  -> create or resume session, stream NDJSON frames with seq
 * - POST /internal/v1/sessions/:id/cancel    -> cooperative `agent.cancel()` + flush
 * - GET  /internal/v1/health                 -> 200 UP / 503 DRAINING + activeTurns, activeHandles, rssBytes
 * - GET  /internal/v1/metrics                -> Prometheus exposition metrics
 *
 * Hardening:
 * - 1 MiB request body hard limit (413 PAYLOAD_TOO_LARGE)
 * - Single active Turn per session (409 SESSION_BUSY)
 * - Fail-closed tenant match on live handle reuse (403 TENANT_MISMATCH)
 * - Read-only Skill progressive disclosure (`availableSkills` + `load_skill` + `read_skill_resource`)
 * - Preset switch preserves projectId & userId when rebinding turn scope
 * - Heartbeat lease-loss & remote-cancel self-abort coordinated via `#handleTurn`
 * - Graceful `drainAndClose()`: 503 DRAINING -> cancel & await in-flight turns (bounded) -> isolated release -> close
 */

import http from 'node:http'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { installAgentBudgetGuard } from './budget-guard.mjs'
import { registerScopedMcpTools } from './tool-bridge.mjs'
import { formatAvailableSkillsReminder, registerReadOnlySkillTools } from './skill-bridge.mjs'
import { formatWorkspaceReminder, registerWorkspaceVfsTools } from './workspace-vfs.mjs'

export const name = 'dsh-cloud-http-worker'

const DEFAULT_MAX_BODY_BYTES = 1_048_576 // 1 MiB
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 25_000
const DEFAULT_TOKEN_REFRESH_TIMEOUT_MS = 15_000
const MAX_TOKEN_REFRESH_BODY_BYTES = 1_048_576
/** setTimeout delays beyond 2^31-1 ms fire immediately in Node; clamp so a bogus expiry can never spin. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1
/** Upper bound of the exponential backoff between rolling-refresh retries. */
const MAX_REFRESH_RETRY_DELAY_MS = 30_000

function describeErrorChain(error) {
  const parts = []
  const seen = new Set()
  let current = error
  while (current && !seen.has(current) && parts.length < 4) {
    seen.add(current)
    if (current instanceof Error) {
      const code = typeof current.code === 'string' ? ` [${current.code}]` : ''
      parts.push(`${current.name}: ${current.message}${code}`)
      current = current.cause
    } else {
      parts.push(String(current))
      break
    }
  }
  return parts.join(' <- ')
}

class PayloadTooLargeError extends Error {
  constructor(limitBytes) {
    super(`Request body exceeds limit (${limitBytes} bytes)`)
    this.code = 'PAYLOAD_TOO_LARGE'
  }
}

function secretsMatch(expectedSecrets, actual) {
  const candidates = (Array.isArray(expectedSecrets) ? expectedSecrets : [expectedSecrets])
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
  if (candidates.length === 0) return false
  if (typeof actual !== 'string' || actual.length === 0) return false
  const actualBuf = Buffer.from(actual, 'utf8')
  let matched = false
  for (const expected of candidates) {
    const expectedBuf = Buffer.from(expected, 'utf8')
    if (expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf)) {
      matched = true
    }
  }
  return matched
}

/**
 * Rolling-refresh timings must never be NaN/negative/non-numeric: `setTimeout(fn, NaN)`
 * fires ~immediately, which would turn the refresh timer into a tight loop against the
 * control plane. Anything invalid falls back to the documented default.
 */
function safeTimingMs(value, fallbackMs) {
  const parsed = Number(value)
  if (value == null || value === '' || !Number.isFinite(parsed) || parsed < 0) return fallbackMs
  return parsed
}

function nonNegativeNumber(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function parseNonNegativeInt(value, fallback) {
  if (value == null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.floor(parsed)
}

export class CloudHttpWorker {
  #handles = new Map()
  #inFlightTurns = new Set()
  #inFlightPromises = new Map()
  #activeTurns = 0
  #rejectedOverloadTotal = 0
  #ephemeralEvictionsTotal = 0
  #vfsCallsTotal = 0
  #idleSinceMs = Date.now()
  #draining = false
  #elDelay = monitorEventLoopDelay({ resolution: 20 })
  #server

  constructor(ctx, config) {
    this.ctx = ctx
    this.port = config.port ?? 3100
    this.host = config.host ?? '0.0.0.0'
    this.internalSecret = typeof config.internalSecret === 'string' ? config.internalSecret.trim() : ''
    this.internalSecondarySecret = typeof config.internalSecondarySecret === 'string' ? config.internalSecondarySecret.trim() : ''
    this.allowInsecureNoSecret = Boolean(config.allowInsecureNoSecret)
    if (!this.internalSecret && !this.allowInsecureNoSecret) {
      throw new Error(
        'WORKER_INTERNAL_SECRET is required (fail-closed). Set WORKER_INTERNAL_SECRET or explicitly set ALLOW_INSECURE_NO_SECRET=true for local development.',
      )
    }
    this.idleEvictMs = config.idleEvictMs ?? 60_000
    this.gracefulShutdownMs = config.gracefulShutdownMs ?? DEFAULT_GRACEFUL_SHUTDOWN_MS
    this.maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.maxConcurrentTurns = parseNonNegativeInt(config.maxConcurrentTurns, 32)
    this.maxActiveHandles = parseNonNegativeInt(config.maxActiveHandles, 64)
    this.defaultProvider = config.defaultProvider ?? 'cloud-demo'
    this.defaultModel = config.defaultModel ?? 'cloud-scripted-v1'
    this.defaultLlmProxyUrl = config.llmProxyBaseUrl ?? ''
    this.skillsBaseUrl = config.skillsBaseUrl ?? ''
    this.vfsBaseUrl = config.vfsBaseUrl ?? ''
    this.mcpToolPrefix = (typeof config.mcpToolPrefix === 'string' && config.mcpToolPrefix.trim())
      ? config.mcpToolPrefix.trim()
      : 'cloud'
    this.enableVideoProposalTool = Boolean(config.enableVideoProposalTool)
    this.persistence = config.persistence
    this.turnCredentials = config.turnCredentials
    this.llmProxy = config.llmProxy ?? null
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
    this.tokenRefreshLeadMs = safeTimingMs(config.tokenRefreshLeadMs, 60_000)
    this.minRefreshDelayMs = Math.max(1, safeTimingMs(config.minRefreshDelayMs, 1_000))
    this.tokenRefreshTimeoutMs = Math.max(1, safeTimingMs(config.tokenRefreshTimeoutMs, DEFAULT_TOKEN_REFRESH_TIMEOUT_MS))

    this.persistence?.setOwnershipAbortHandler?.((sessionId, reason) => {
      this.#handleOwnershipAbort(sessionId, reason)
    })
  }

  async start() {
    this.#server = http.createServer((req, res) => {
      this.#handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          const status = err instanceof PayloadTooLargeError ? 413 : 500
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ code: err?.code ?? 'INTERNAL_ERROR', error: err?.message ?? String(err) }))
        } else {
          res.end()
        }
      })
    })
    // Disable Node 22's default 300s requestTimeout so slow reasoning streams (>300s) are not cut off mid-turn.
    this.#server.requestTimeout = 0
    this.#server.headersTimeout = 60_000
    this.#server.keepAliveTimeout = 65_000
    this.#elDelay.enable()
    await new Promise((resolve) => this.#server.listen(this.port, this.host, resolve))
    return this.#server.address()
  }

  async drainAndClose() {
    this.#draining = true

    for (const sessionId of [...this.#inFlightTurns]) {
      const entry = this.#handles.get(sessionId)
      if (entry) {
        entry.abortReason = entry.abortReason || 'worker_draining'
        entry.handle.agent.cancel({ kind: 'system', reason: 'Worker is draining (SIGTERM)' })
      }
    }

    const pendingTurns = [...this.#inFlightPromises.values()]
    if (pendingTurns.length > 0 && this.gracefulShutdownMs > 0) {
      let drainTimer
      await Promise.race([
        Promise.allSettled(pendingTurns),
        new Promise((resolve) => {
          drainTimer = setTimeout(resolve, this.gracefulShutdownMs)
          drainTimer.unref?.()
        }),
      ]).finally(() => clearTimeout(drainTimer))
    }

    const failures = []
    for (const [sessionId] of [...this.#handles]) {
      try {
        await this.#evictSession(sessionId)
      } catch (err) {
        failures.push(err)
      }
    }
    await this.persistence?.flush?.().catch(() => {})
    this.#elDelay.disable()
    if (this.#server) {
      await new Promise((resolve) => this.#server.close(() => resolve()))
    }
    for (const failure of failures) {
      this.ctx.logger?.warn(`dsh-cloud-worker: session release failed during shutdown: ${String(failure)}`)
    }
  }

  #handleOwnershipAbort(sessionId, reason) {
    const entry = this.#handles.get(sessionId)
    if (!entry) return
    if (this.#inFlightTurns.has(sessionId)) {
      entry.abortReason = reason
      entry.handle.agent.cancel({
        kind: 'system',
        reason: reason === 'cancelled_remotely'
          ? 'Cancelled cooperatively via control-plane lease flag'
          : 'Write lease lost or renewal failed',
      })
    } else {
      this.#evictSession(sessionId).catch(() => {})
    }
  }

  async #handleHttp(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    const requestId = req.headers['x-request-id'] || `req_${randomUUID().slice(0, 8)}`
    res.setHeader('X-Request-Id', requestId)

    if (req.method === 'GET' && url.pathname === '/internal/v1/health') {
      const status = this.#draining ? 503 : 200
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        status: this.#draining ? 'DRAINING' : 'UP',
        activeTurns: this.#activeTurns,
        activeHandles: this.#handles.size,
        rssBytes: process.memoryUsage().rss,
        idleSinceMs: this.#activeTurns === 0 ? this.#idleSinceMs : null,
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/internal/v1/metrics') {
      const rss = process.memoryUsage().rss
      const heapUsed = process.memoryUsage().heapUsed
      const rawP50 = this.#elDelay.percentile(50) / 1e6
      const rawP99 = this.#elDelay.percentile(99) / 1e6
      const elLagP50Ms = Number.isFinite(rawP50) && rawP50 >= 0 ? Number(rawP50.toFixed(3)) : 0
      const elLagP99Ms = Number.isFinite(rawP99) && rawP99 >= 0 ? Number(rawP99.toFixed(3)) : 0
      const llmProxyInflight = nonNegativeNumber(this.llmProxy?.inFlightCount ?? 0)
      const body = [
        '# HELP dsh_cloud_worker_active_turns Current in-flight turns',
        '# TYPE dsh_cloud_worker_active_turns gauge',
        `dsh_cloud_worker_active_turns ${this.#activeTurns}`,
        '# HELP dsh_cloud_worker_active_handles Current live AgentHandles in memory',
        '# TYPE dsh_cloud_worker_active_handles gauge',
        `dsh_cloud_worker_active_handles ${this.#handles.size}`,
        '# HELP dsh_cloud_worker_rss_bytes Process resident set size in bytes',
        '# TYPE dsh_cloud_worker_rss_bytes gauge',
        `dsh_cloud_worker_rss_bytes ${rss}`,
        '# HELP dsh_cloud_worker_heap_used_bytes V8 heap used in bytes',
        '# TYPE dsh_cloud_worker_heap_used_bytes gauge',
        `dsh_cloud_worker_heap_used_bytes ${heapUsed}`,
        '# HELP dsh_cloud_worker_draining Whether the worker is draining (1) or accepting (0)',
        '# TYPE dsh_cloud_worker_draining gauge',
        `dsh_cloud_worker_draining ${this.#draining ? 1 : 0}`,
        '# HELP dsh_cloud_worker_event_loop_lag_p50_ms Event loop delay p50 in milliseconds',
        '# TYPE dsh_cloud_worker_event_loop_lag_p50_ms gauge',
        `dsh_cloud_worker_event_loop_lag_p50_ms ${elLagP50Ms}`,
        '# HELP dsh_cloud_worker_event_loop_lag_p99_ms Event loop delay p99 in milliseconds',
        '# TYPE dsh_cloud_worker_event_loop_lag_p99_ms gauge',
        `dsh_cloud_worker_event_loop_lag_p99_ms ${elLagP99Ms}`,
        '# HELP dsh_cloud_worker_rejected_overload_total Total turns rejected due to concurrency or handle capacity limits',
        '# TYPE dsh_cloud_worker_rejected_overload_total counter',
        `dsh_cloud_worker_rejected_overload_total ${this.#rejectedOverloadTotal}`,
        '# HELP dsh_cloud_worker_ephemeral_evictions_total Total ephemeral sessions evicted immediately upon turn completion',
        '# TYPE dsh_cloud_worker_ephemeral_evictions_total counter',
        `dsh_cloud_worker_ephemeral_evictions_total ${this.#ephemeralEvictionsTotal}`,
        '# HELP dsh_cloud_worker_llm_proxy_inflight Current in-flight upstream LLM proxy HTTP requests',
        '# TYPE dsh_cloud_worker_llm_proxy_inflight gauge',
        `dsh_cloud_worker_llm_proxy_inflight ${llmProxyInflight}`,
        '# HELP dsh_cloud_worker_vfs_calls_total Total workspace VFS tool invocations executed',
        '# TYPE dsh_cloud_worker_vfs_calls_total counter',
        `dsh_cloud_worker_vfs_calls_total ${this.#vfsCallsTotal}`,
        '',
      ].join('\n')
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
      res.end(body)
      return
    }

    if (!this.allowInsecureNoSecret
        && !secretsMatch([this.internalSecret, this.internalSecondarySecret], req.headers['x-internal-worker-secret'])) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized internal worker call' }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/internal/v1/turns') {
      if (this.#draining) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 'WORKER_DRAINING', error: 'worker is draining' }))
        return
      }
      const payload = await readJsonBody(req, this.maxBodyBytes)
      payload.requestId = payload.requestId || requestId
      await this.#handleTurn(payload, res)
      return
    }

    const cancelMatch = url.pathname.match(/^\/internal\/v1\/sessions\/([^/]+)\/cancel$/)
    if (req.method === 'POST' && cancelMatch) {
      const sessionId = decodeURIComponent(cancelMatch[1])
      const entry = this.#handles.get(sessionId)
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ cancelled: false, code: 'NOT_ON_THIS_WORKER', reason: 'session not active on this worker' }))
        return
      }
      const reqTenantId = typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'].trim() : ''
      if (reqTenantId) {
        if (reqTenantId !== entry.tenantId) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            cancelled: false,
            code: 'TENANT_MISMATCH',
            message: 'Session belongs to a different tenant',
          }))
          return
        }
      } else {
        console.warn(`[dsh-cloud-worker] deprecation: POST /internal/v1/sessions/${sessionId}/cancel called without X-Tenant-Id header`)
      }
      entry.handle.agent.cancel({ kind: 'user', reason: 'Cancelled by user via control plane' })
      await entry.handle.agent.whenIdle()
      await this.ctx.serial('session/flush', entry.handle.agent.session)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ cancelled: true, sessionId }))
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  }

  async #handleTurn(payload, res) {
    if (!payload.tenantId || typeof payload.tenantId !== 'string' || payload.tenantId.trim().length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'tenantId is required (fail-closed)' }))
      return
    }

    const rawSessionId = payload.sessionId || `sess_${randomUUID().slice(0, 12)}`
    const sessionId = SessionId(rawSessionId)

    const uiStateCheck = validateUiState(payload.uiState)
    if (!uiStateCheck.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        type: 'turn_error',
        sessionId,
        code: 'INVALID_UI_STATE',
        message: uiStateCheck.error,
      }))
      return
    }

    if (payload.llmOptions !== undefined && payload.llmOptions !== null && !isPlainJsonObject(payload.llmOptions)) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        type: 'turn_error',
        sessionId,
        code: 'INVALID_LLM_OPTIONS',
        message: 'llmOptions must be a plain JSON object',
      }))
      return
    }

    if (payload.vfsConfig !== undefined && payload.vfsConfig !== null && !isPlainJsonObject(payload.vfsConfig)) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        type: 'turn_error',
        sessionId,
        code: 'INVALID_VFS_CONFIG',
        message: 'vfsConfig must be a plain JSON object',
      }))
      return
    }

    if (this.#inFlightTurns.has(sessionId)) {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        type: 'turn_error',
        sessionId,
        code: 'SESSION_BUSY',
        message: 'Another Turn is already in progress for this session',
      }))
      return
    }

    const cached = this.#handles.get(sessionId)
    if (cached && cached.tenantId !== payload.tenantId) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        type: 'turn_error',
        sessionId,
        code: 'TENANT_MISMATCH',
        message: 'Session belongs to a different tenant',
      }))
      return
    }

    if (this.maxConcurrentTurns > 0 && this.#activeTurns >= this.maxConcurrentTurns) {
      this.#rejectedOverloadTotal += 1
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' })
      res.end(JSON.stringify({
        type: 'turn_error',
        sessionId,
        code: 'WORKER_OVERLOADED',
        message: `Worker concurrent turn limit reached (${this.maxConcurrentTurns})`,
        activeTurns: this.#activeTurns,
        maxConcurrentTurns: this.maxConcurrentTurns,
      }))
      return
    }

    if (this.maxActiveHandles > 0 && !cached && this.#handles.size >= this.maxActiveHandles) {
      await this.#evictOldestIdleHandle()
      if (this.#handles.size >= this.maxActiveHandles) {
        this.#rejectedOverloadTotal += 1
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' })
        res.end(JSON.stringify({
          type: 'turn_error',
          sessionId,
          code: 'WORKER_OVERLOADED',
          message: `Worker active handle limit reached (${this.maxActiveHandles})`,
          activeHandles: this.#handles.size,
          maxActiveHandles: this.maxActiveHandles,
        }))
        return
      }
    }

    const provider = payload.provider || this.defaultProvider
    const model = payload.model || this.defaultModel
    const ephemeral = payload.ephemeral === true
    const disableMcp = payload.disableMcp === true || payload.delegatedAuth?.disableMcp === true
    const disableSkills = payload.disableSkills === true || payload.delegatedAuth?.disableSkills === true
    const vfsConfig = isPlainJsonObject(payload.vfsConfig) ? payload.vfsConfig : null
    const llmOptions = isPlainJsonObject(payload.llmOptions) ? payload.llmOptions : null

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    const writeFrame = (frame) => {
      if (!res.writableEnded) {
        res.write(`${JSON.stringify(frame)}\n`)
      }
    }

    this.#inFlightTurns.add(sessionId)
    this.#activeTurns += 1

    const turnExecution = (async () => {
      const proposals = []
      let entry
      let wallClockTimer
      let tokenRefreshCtl
      let wallClockTimedOut = false
      let mustEvictOnFinish = ephemeral

      try {
        this.persistence?.bindTurnScope?.(sessionId, {
          tenantId: payload.tenantId,
          projectId: payload.projectId,
          ownerUserId: payload.userId,
          preset: payload.preset,
          ownerGeneration: payload.ownerGeneration,
          requestId: payload.requestId,
          ephemeral,
        })

        const mcpToolPrefix = (typeof payload.delegatedAuth?.mcpToolPrefix === 'string' && payload.delegatedAuth.mcpToolPrefix.trim())
          ? payload.delegatedAuth.mcpToolPrefix.trim()
          : this.mcpToolPrefix
        const enableVideoProposalTool = typeof payload.enableVideoProposalTool === 'boolean'
          ? payload.enableVideoProposalTool
          : this.enableVideoProposalTool
        const allowedDomains = Array.isArray(payload.delegatedAuth?.allowedDomains)
          ? payload.delegatedAuth.allowedDomains
          : []

        entry = await this.#ensureHandle(sessionId, {
          tenantId: payload.tenantId,
          projectId: payload.projectId,
          userId: payload.userId,
          turnId: payload.turnId,
          provider,
          model,
          preset: payload.preset,
          budget: payload.budget,
          delegatedAuth: payload.delegatedAuth,
          availableSkills: payload.availableSkills,
          skillsBaseUrl: payload.delegatedAuth?.skillsBaseUrl,
          vfsBaseUrl: payload.delegatedAuth?.vfsBaseUrl,
          permissionMode: payload.permissionMode,
          disableMcp,
          disableSkills,
          ephemeral,
          vfsConfig,
          mcpToolPrefix,
          enableVideoProposalTool,
          requestId: payload.requestId,
        })

        entry.convergenceRef.current = false
        if (payload.delegatedAuth?.llmProxyUrl || this.defaultLlmProxyUrl) {
          this.turnCredentials?.set(sessionId, {
            llmProxyUrl: payload.delegatedAuth?.llmProxyUrl || this.defaultLlmProxyUrl,
            llmToken: payload.delegatedAuth?.llmToken,
            // v0.1.2：仅配置 LLM_PROXY_BASE_URL 时也必须携带租户/用户头。
            tenantId: payload.tenantId,
            userId: payload.userId,
            sessionId,
            turnId: payload.turnId,
            llmOptions,
            convergenceRef: entry.convergenceRef,
          })
        }

        entry.abortReason = undefined
        entry.turnAuth.current = payload.delegatedAuth
        entry.turnBudget.current = payload.budget
        entry.turnSkills.current = Array.isArray(payload.availableSkills) ? payload.availableSkills : []
        entry.turnScope.current = {
          tenantId: payload.tenantId,
          userId: payload.userId,
          projectId: payload.projectId,
          sessionId,
          turnId: payload.turnId,
          requestId: payload.requestId,
          allowedDomains,
          skillsBaseUrl: payload.delegatedAuth?.skillsBaseUrl || this.skillsBaseUrl,
          vfsBaseUrl: payload.delegatedAuth?.vfsBaseUrl || this.vfsBaseUrl,
          workspaceTaskGuidance: payload.workspaceTaskGuidance,
          vfsConfig,
        }
        entry.turnSink.current = (proposal) => {
          proposals.push(proposal)
          writeFrame({ type: 'approval_required', proposal })
        }
        entry.turnUiCommandSink.current = (evt) => {
          writeFrame({ type: 'ui_command', ...evt })
        }
        tokenRefreshCtl = this.#startTokenRefresh(entry, payload, sessionId)

        clearTimeout(entry.evictTimer)
        entry.turnActive = true
        const agent = entry.handle.agent
        const selectedModel = agent.model.current()
        if (provider !== selectedModel?.provider || model !== selectedModel?.model) {
          agent.model.select({ provider, model })
        }

        const maxWallClockMs = Number(payload.budget?.maxWallClockMs)
        if (Number.isFinite(maxWallClockMs) && maxWallClockMs > 0) {
          wallClockTimer = setTimeout(() => {
            wallClockTimedOut = true
            agent.cancel({
              kind: 'user',
              reason: `Turn wall-clock budget exceeded (${maxWallClockMs}ms)`,
            })
          }, maxWallClockMs)
          wallClockTimer.unref?.()
        }

        let turnEndReason = 'completed'
        const usage = {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          steps: 0,
          toolCalls: 0,
        }
        const activeToolCalls = new Map()
        const offStream = this.ctx.on('agent/assistant-stream', ({ agent: src, frame }) => {
          if (src.id !== sessionId) return
          if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
            writeFrame({ type: 'text_delta', delta: frame.chunk.text })
          } else if (frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta') {
            writeFrame({ type: 'reasoning_delta', delta: frame.chunk.text })
          }
        })
        const offSessionEvent = this.ctx.on('session/event', (session, event) => {
          if (session.id !== sessionId) return
          if (event.type === 'turn/start') {
            writeFrame({ type: 'turn_started', sessionId, seq: event.seq })
          } else if (event.type === 'step/start') {
            usage.steps += 1
          } else if (event.type === 'assistant/message') {
            const eventUsage = event.data?.usage
            if (eventUsage && typeof eventUsage === 'object') {
              const inTok = nonNegativeNumber(eventUsage.inputTokens)
              const outTok = nonNegativeNumber(eventUsage.outputTokens)
              const totTok = eventUsage.totalTokens != null
                ? nonNegativeNumber(eventUsage.totalTokens)
                : (inTok + outTok)
              usage.inputTokens += inTok
              usage.outputTokens += outTok
              usage.totalTokens += totTok
            }
          } else if (event.type === 'tool/call') {
            usage.toolCalls += 1
            const callId = event.data.callId != null ? String(event.data.callId) : ''
            if (callId) {
              activeToolCalls.set(callId, { name: event.data.name, startedAtMs: Date.now() })
            }
            writeFrame({ type: 'tool_call', seq: event.seq, callId: event.data.callId, name: event.data.name, args: event.data.arguments })
          } else if (event.type === 'tool/result') {
            const rawCallId = event.data.message?.toolCallId
              ?? event.data.message?.source?.callId
              ?? event.data.message?.callId
            const callId = rawCallId != null ? String(rawCallId) : ''
            const meta = callId ? activeToolCalls.get(callId) : undefined
            if (callId) activeToolCalls.delete(callId)
            const durationMs = meta ? Math.max(0, Date.now() - meta.startedAtMs) : undefined
            const summary = summarizeToolResultContent(event.data.message?.content, event.data.error, 300)
            const resultMeta = event.data?.meta
            const hasResultMeta = resultMeta !== null && typeof resultMeta === 'object' && !Array.isArray(resultMeta)
            writeFrame({
              type: 'tool_result',
              seq: event.seq,
              callId,
              ...(meta?.name ? { name: meta.name } : {}),
              isError: event.data.message?.isError === true,
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(summary ? { summary } : {}),
              ...(hasResultMeta && resultMeta.presentation !== undefined ? { presentation: resultMeta.presentation } : {}),
              ...(hasResultMeta && resultMeta.presentationTruncated === true ? { presentationTruncated: true } : {}),
            })
          } else if (event.type === 'turn/end') {
            turnEndReason = event.data?.reason?.kind ?? 'completed'
          }
        })

        const skillsReminder = formatAvailableSkillsReminder(entry.turnSkills.current)
        const workspaceReminder = formatWorkspaceReminder(
          Boolean(entry.turnScope.current.vfsBaseUrl),
          entry.turnScope.current.workspaceTaskGuidance,
          vfsConfig)
        const uiStateReminder = formatUiStateReminder(uiStateCheck.normalized)
        const promptText = payload.prompt?.text ?? ''
        const combinedText = [workspaceReminder, skillsReminder, uiStateReminder, promptText]
          .filter(Boolean).join('\n\n')

        try {
          agent.followup({
            id: MessageId(randomUUID()),
            role: 'user',
            content: [{ type: 'text', text: combinedText }],
            source: { kind: 'user' },
          })
          await agent.whenIdle()
          if (entry.abortReason !== 'lease_lost') {
            await this.ctx.serial('session/flush', agent.session)
          }
        } finally {
          clearTimeout(wallClockTimer)
          tokenRefreshCtl?.stop()
          offStream()
          offSessionEvent()
          if (entry) {
            entry.turnSink.current = undefined
            entry.turnUiCommandSink.current = undefined
            entry.turnAuth.current = undefined
            entry.turnAuth.refresh = undefined
            entry.refreshPromise = undefined
            entry.turnSkills.current = []
          }
        }

        if (entry.abortReason === 'lease_lost') {
          mustEvictOnFinish = true
          writeFrame({
            type: 'turn_error',
            sessionId,
            code: 'LEASE_LOST',
            message: 'Session write lease was lost or renewal failed; Turn aborted to prevent split-brain',
          })
        } else if (entry.abortReason === 'auth_rejected') {
          mustEvictOnFinish = true
          writeFrame({
            type: 'turn_error',
            sessionId,
            code: 'AUTH_REJECTED',
            message: 'Delegated token refresh was rejected; Turn aborted',
          })
        } else {
          const finalReason = wallClockTimedOut
            ? 'wall_clock_timeout'
            : (entry.abortReason || turnEndReason)
          writeFrame({
            type: 'turn_ended',
            sessionId,
            seq: agent.session.seq - 1,
            reason: finalReason,
            lastDurableSeq: agent.session.seq - 1,
            proposals,
            usage,
          })
        }
      } catch (err) {
        const diagnostic = describeErrorChain(err)
        console.error(`[dsh-cloud-worker] turn failed session=${sessionId}: ${diagnostic}`)
        writeFrame({
          type: 'turn_error',
          sessionId,
          code: err?.code ?? 'WORKER_ERROR',
          message: diagnostic,
        })
      } finally {
        clearTimeout(wallClockTimer)
        tokenRefreshCtl?.stop()
        this.#inFlightTurns.delete(sessionId)
        this.#inFlightPromises.delete(sessionId)
        this.#activeTurns = Math.max(0, this.#activeTurns - 1)
        if (this.#activeTurns === 0) this.#idleSinceMs = Date.now()
        this.turnCredentials?.delete(sessionId)
        if (entry) {
          entry.convergenceRef.current = false
          entry.turnActive = false
          entry.lastActiveAt = Date.now()
          if (mustEvictOnFinish) {
            if (ephemeral) this.#ephemeralEvictionsTotal += 1
            await this.#evictSession(sessionId).catch(() => {})
          } else {
            this.#scheduleEviction(sessionId, entry)
          }
        }
        res.end()
      }
    })()

    this.#inFlightPromises.set(sessionId, turnExecution)
    await turnExecution
  }

  /** 供 LLM 代理在 401 时做一次按需兜底刷新。 */
  async refreshTurnAuth(sessionId) {
    const entry = this.#handles.get(sessionId)
    if (entry?.turnAuth?.refresh) return entry.turnAuth.refresh()
    return false
  }

  /**
   * Rolling delegated-token refresh for slow turns.
   *
   * Failure semantics (Wave 6.5):
   * - 403/409 from the control plane is terminal: stop the timer, mark the Turn
   *   `auth_rejected` and cancel it (both the timer path and the 401 on-demand path).
   * - Any other failure (network error, 5xx, timeout, malformed payload) is transient:
   *   the timer backs off and retries, and the on-demand 401 path stays usable. A single
   *   transient blip must never disable renewal for the rest of a slow Turn.
   * - `stop()` is terminal for the Turn: late responses are discarded and never touch the
   *   shared `entry` again (the next Turn on the same session may already be running).
   * - The timer path and the 401 path share one in-flight promise per session entry.
   */
  #startTokenRefresh(entry, payload, sessionId) {
    const auth = payload.delegatedAuth || {}
    if (!auth.tokenRefreshUrl || !auth.tokenExpiresAt || !payload.turnId) return null
    const state = { timer: undefined, stopped: false, controller: undefined, failures: 0 }

    const refresh = async () => {
      if (state.stopped) return false
      if (entry.refreshPromise) return entry.refreshPromise
      const current = entry.turnAuth.current
      if (!current?.mcpToken) return false
      const controller = new AbortController()
      state.controller = controller
      if (state.stopped) {
        if (state.controller === controller) state.controller = undefined
        return false
      }
      const timeoutTimer = setTimeout(
        () => controller.abort(new Error(`delegated token refresh timed out after ${this.tokenRefreshTimeoutMs}ms`)),
        this.tokenRefreshTimeoutMs,
      )
      timeoutTimer.unref?.()
      const attempt = (async () => {
        try {
          controller.signal.throwIfAborted()
          const res = await this.fetchImpl(auth.tokenRefreshUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(this.internalSecret ? { 'X-Internal-Worker-Secret': this.internalSecret } : {}),
              'X-Tenant-Id': payload.tenantId,
              'X-Agent-Session-Id': sessionId,
              'X-Agent-Turn-Id': payload.turnId,
              Authorization: `Bearer ${current.mcpToken}`,
            },
            signal: controller.signal,
          })
          const response = await readRefreshResponse(res, controller.signal)
          if (response.status !== 200) return response

          let data
          try {
            data = JSON.parse(response.body)
          } catch {
            throw new Error('delegated token refresh returned a non-JSON body')
          }
          if (!data?.token) throw new Error('delegated token refresh returned no token')
          const expiresAt = Date.parse(data.expiresAt ?? '')
          // A token that expires within one scheduling interval cannot be renewed usefully:
          // accepting it would overwrite `current` and clamp every subsequent refresh to
          // minRefreshDelayMs, rotating tokens in a high-frequency loop. Require a finite,
          // strictly future window with at least one full refresh interval available.
          const minimumValidityMs = Math.max(1, this.minRefreshDelayMs + this.tokenRefreshLeadMs)
          if (!Number.isFinite(expiresAt) || expiresAt - Date.now() < minimumValidityMs) {
            throw new Error('delegated token refresh returned an invalid, expired, or too-short expiresAt')
          }
          controller.signal.throwIfAborted()
          return { status: response.status, data }
        } catch (error) {
          // Aborted by stop() after the Turn ended: nothing left to renew for this Turn.
          if (state.stopped) return false
          throw error
        } finally {
          // Keep the deadline armed through response-body consumption and JSON validation.
          clearTimeout(timeoutTimer)
          if (state.controller === controller) state.controller = undefined
        }
      })()
      // Only the owner of the slot may clear it: a late attempt from a previous Turn must
      // not drop the single-flight marker of the Turn that is running now.
      const tracked = attempt
        .then((response) => {
          // A response that lands after this Turn ended (or after a newer Turn started on the
          // same session) must never overwrite credentials or abort that newer Turn.
          if (state.stopped) return false
          if (!response) return false
          if (response.status === 403 || response.status === 409) {
            // Abort immediately for BOTH the timer path and the 401 on-demand
            // refreshTurnAuth path before the rejection propagates.
            state.stopped = true
            clearTimeout(state.timer)
            entry.abortReason = 'auth_rejected'
            entry.handle?.agent?.cancel?.({ kind: 'user', reason: 'Delegated token refresh was rejected' })
            const error = new Error(`delegated token refresh rejected (${response.status})`)
            error.code = 'AUTH_REJECTED'
            error.status = response.status
            throw error
          }
          if (response.status !== 200) {
            throw new Error(`delegated token refresh failed (${response.status}): ${response.body}`)
          }
          const { data } = response
          entry.turnAuth.current = {
            ...entry.turnAuth.current,
            mcpToken: data.token,
            llmToken: data.token,
            tokenExpiresAt: data.expiresAt,
          }
          const creds = this.turnCredentials?.get(sessionId)
          if (creds) {
            this.turnCredentials.set(sessionId, { ...creds, llmToken: data.token })
          }
          state.failures = 0
          return true
        })
        .finally(() => {
          if (entry.refreshPromise === tracked) entry.refreshPromise = undefined
        })
      entry.refreshPromise = tracked
      return tracked
    }
    entry.turnAuth.refresh = refresh

    const schedule = () => {
      if (state.stopped) return
      const expiresAt = Date.parse(entry.turnAuth.current?.tokenExpiresAt || '')
      // Invalid/absent expiry: never spin; the on-demand 401 path still renews.
      if (!Number.isFinite(expiresAt)) return
      const delay = Math.min(
        MAX_TIMER_DELAY_MS,
        Math.max(this.minRefreshDelayMs, expiresAt - Date.now() - this.tokenRefreshLeadMs),
      )
      state.timer = setTimeout(async () => {
        if (state.stopped) return
        try {
          if (await refresh()) schedule()
        } catch {
          // 403/409 already aborted this Turn (terminal); a Turn that ended meanwhile is
          // handled by stop(). Everything else is transient: back off, retry later and keep
          // the on-demand path alive.
          if (state.stopped) return
          state.failures += 1
          const retryDelay = Math.min(
            MAX_REFRESH_RETRY_DELAY_MS,
            this.minRefreshDelayMs * 2 ** state.failures,
          )
          state.timer = setTimeout(schedule, retryDelay)
          state.timer.unref?.()
        }
      }, delay)
      state.timer.unref?.()
    }
    schedule()
    return {
      stop() {
        state.stopped = true
        clearTimeout(state.timer)
        state.controller?.abort()
      },
    }
  }

  async #ensureHandle(sessionId, opts) {
    const domainKey = [...(opts.delegatedAuth?.allowedDomains ?? [])].sort().join(',')
    const mcpToolPrefix = opts.mcpToolPrefix || this.mcpToolPrefix
    const enableVideoProposalTool = Boolean(opts.enableVideoProposalTool)
    const permissionMode = typeof opts.permissionMode === 'string' ? opts.permissionMode.trim().toLowerCase() : ''
    const vfsBaseUrl = opts.vfsBaseUrl || this.vfsBaseUrl || ''
    const disableMcp = Boolean(opts.disableMcp)
    const disableSkills = Boolean(opts.disableSkills)
    const ephemeral = Boolean(opts.ephemeral)
    const vfsConfigKey = opts.vfsConfig ? JSON.stringify(canonicalizeJson(opts.vfsConfig)) : ''
    const existing = this.#handles.get(sessionId)
    if (existing) {
      if (
        existing.domainKey === domainKey
        && existing.provider === opts.provider
        && existing.model === opts.model
        && existing.mcpToolPrefix === mcpToolPrefix
        && existing.enableVideoProposalTool === enableVideoProposalTool
        && existing.permissionMode === permissionMode
        && existing.vfsBaseUrl === vfsBaseUrl
        && existing.disableMcp === disableMcp
        && existing.disableSkills === disableSkills
        && existing.ephemeral === ephemeral
        && existing.vfsConfigKey === vfsConfigKey
      ) {
        return existing
      }
      await this.#evictSession(sessionId)
      this.persistence?.bindTurnScope?.(sessionId, {
        tenantId: opts.tenantId,
        projectId: opts.projectId,
        ownerUserId: opts.userId,
        preset: opts.preset,
        requestId: opts.requestId,
        ephemeral,
      })
    }

    const turnSink = { current: undefined }
    const turnUiCommandSink = { current: undefined }
    const turnAuth = { current: opts.delegatedAuth }
    const turnBudget = { current: opts.budget }
    const convergenceRef = { current: false }
    const turnSkills = { current: Array.isArray(opts.availableSkills) ? opts.availableSkills : [] }
    const turnScope = {
      current: {
        tenantId: opts.tenantId,
        userId: opts.userId,
        projectId: opts.projectId,
        sessionId,
        turnId: opts.turnId,
        requestId: opts.requestId,
        allowedDomains: Array.isArray(opts.delegatedAuth?.allowedDomains) ? opts.delegatedAuth.allowedDomains : [],
        skillsBaseUrl: opts.skillsBaseUrl || this.skillsBaseUrl,
        vfsBaseUrl,
        vfsConfig: opts.vfsConfig ?? null,
      },
    }

    const setup = async (agentCtx) => {
      installAgentBudgetGuard(agentCtx, turnBudget, convergenceRef, sessionId)
      if (!disableMcp) {
        await registerScopedMcpTools(agentCtx, {
          turnAuthRef: turnAuth,
          turnScopeRef: turnScope,
          allowedDomains: opts.delegatedAuth?.allowedDomains,
          toolPrefix: mcpToolPrefix,
          enableVideoProposalTool,
          persistenceBaseUrl: this.persistence?.baseUrl,
          internalSecret: this.internalSecret,
          fetchImpl: this.fetchImpl,
          onProposal: (proposal) => turnSink.current?.(proposal),
          onUiCommand: (evt) => turnUiCommandSink.current?.(evt),
        })
      }
      if (!disableSkills) {
        registerReadOnlySkillTools(agentCtx, {
          sessionId,
          turnScopeRef: turnScope,
          turnSkillsRef: turnSkills,
          skillsBaseUrl: this.skillsBaseUrl,
          internalSecret: this.internalSecret,
          fetchImpl: this.fetchImpl,
        })
      }
      registerWorkspaceVfsTools(agentCtx, {
        sessionId,
        turnScopeRef: turnScope,
        turnAuthRef: turnAuth,
        turnBudgetRef: turnBudget,
        permissionMode: opts.permissionMode,
        vfsConfig: opts.vfsConfig,
        vfsEnabled: Boolean(turnScope.current.vfsBaseUrl),
        internalSecret: this.internalSecret,
        fetchImpl: this.fetchImpl,
        onVfsCall: () => { this.#vfsCallsTotal += 1 },
      })
    }

    let handle
    const existingSnap = await this.ctx.sessionPersistence.stat(sessionId)
    if (existingSnap) {
      handle = await this.ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: { provider: opts.provider, model: opts.model },
        setup,
      })
    } else {
      handle = await this.ctx.agents.create({
        sessionId,
        meta: { agentPreset: opts.preset ?? 'default' },
        agentOptions: { provider: opts.provider, model: opts.model },
        setup,
      })
    }

    const entry = {
      handle,
      tenantId: opts.tenantId,
      projectId: opts.projectId,
      userId: opts.userId,
      domainKey,
      provider: opts.provider,
      model: opts.model,
      mcpToolPrefix,
      enableVideoProposalTool,
      permissionMode,
      vfsBaseUrl,
      disableMcp,
      disableSkills,
      ephemeral,
      vfsConfigKey,
      lastActiveAt: Date.now(),
      evictTimer: undefined,
      turnActive: false,
      abortReason: undefined,
      turnSink,
      turnUiCommandSink,
      turnAuth,
      turnBudget,
      convergenceRef,
      turnSkills,
      turnScope,
    }
    this.#handles.set(sessionId, entry)
    return entry
  }

  async #evictOldestIdleHandle() {
    let oldestSessionId = null
    let oldestAt = Infinity
    for (const [sid, entry] of this.#handles.entries()) {
      if (entry.turnActive || this.#inFlightTurns.has(sid)) continue
      if (entry.lastActiveAt < oldestAt) {
        oldestAt = entry.lastActiveAt
        oldestSessionId = sid
      }
    }
    if (oldestSessionId) {
      await this.#evictSession(oldestSessionId).catch(() => {})
    }
  }

  #scheduleEviction(sessionId, entry) {
    clearTimeout(entry.evictTimer)
    entry.evictTimer = setTimeout(() => {
      if (!entry.turnActive && !this.#inFlightTurns.has(sessionId)) {
        this.#evictSession(sessionId).catch(() => {})
      }
    }, this.idleEvictMs)
    entry.evictTimer.unref?.()
  }

  async #evictSession(sessionId) {
    const entry = this.#handles.get(sessionId)
    if (!entry) return
    clearTimeout(entry.evictTimer)
    this.#handles.delete(sessionId)
    await entry.handle.dispose()
    this.persistence?.clearTurnScope?.(sessionId)
  }
}

export const MAX_UI_STATE_BYTES = 8_192

function isPlainJsonObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (isPlainJsonObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      const v = value[key]
      if (v !== undefined) out[key] = canonicalizeJson(v)
    }
    return out
  }
  return value
}

export function validateUiState(uiState, maxBytes = MAX_UI_STATE_BYTES) {
  if (uiState === undefined || uiState === null) {
    return { ok: true, normalized: null }
  }
  if (!isPlainJsonObject(uiState)) {
    return { ok: false, error: `uiState must be a plain JSON object <= ${maxBytes} bytes` }
  }
  let serialized
  let normalized
  try {
    normalized = canonicalizeJson(uiState)
    serialized = JSON.stringify(normalized)
  } catch {
    return { ok: false, error: `uiState must be a plain JSON object <= ${maxBytes} bytes` }
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    return { ok: false, error: `uiState exceeds limit (${maxBytes} bytes)` }
  }
  return { ok: true, normalized, serialized }
}

function formatUiStateScalar(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (isPlainJsonObject(item)) {
          if (typeof item.label === 'string' && item.label.trim()) {
            const meta = [item.kind, item.id].filter(Boolean).join(': ')
            return meta ? `${item.label.trim()}（${meta}）` : item.label.trim()
          }
          return Object.entries(item)
            .filter(([, v]) => v !== undefined && v !== null && v !== '')
            .map(([k, v]) => `${k}=${formatUiStateScalar(v)}`)
            .join(', ')
        }
        return formatUiStateScalar(item)
      })
      .filter(Boolean)
      .join('、')
  }
  if (isPlainJsonObject(value)) {
    return Object.entries(value)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}: ${formatUiStateScalar(v)}`)
      .join('；')
  }
  return String(value)
}

export function formatUiStateReminder(uiState) {
  if (!uiState || !isPlainJsonObject(uiState) || Object.keys(uiState).length === 0) return ''
  const canonical = canonicalizeJson(uiState)
  const lines = []
  const consumed = new Set()

  const take = (key) => {
    consumed.add(key)
    const val = canonical[key]
    if (val === undefined || val === null) return null
    if (typeof val === 'string' && val.trim() === '') return null
    if (Array.isArray(val) && val.length === 0) return null
    if (isPlainJsonObject(val) && Object.keys(val).length === 0) return null
    return val
  }

  const projectName = take('projectName')
  const projectId = take('projectId')
  if (projectName && projectId) {
    lines.push(`- 当前项目：${projectName}（projectId: ${projectId}）`)
  } else if (projectName) {
    lines.push(`- 当前项目：${projectName}`)
  } else if (projectId) {
    lines.push(`- 当前项目 ID：${projectId}`)
  }

  const areaLabel = take('areaLabel')
  const route = take('route')
  if (areaLabel && route) {
    lines.push(`- 当前页面：${areaLabel}（路由：${route}）`)
  } else if (areaLabel) {
    lines.push(`- 当前页面：${areaLabel}`)
  } else if (route) {
    lines.push(`- 当前路由：${route}`)
  }

  const knownLabels = [
    ['scopeProfile', '当前助手作用域'],
    ['canvasId', '当前画布 ID'],
    ['episodeId', '当前剧集 ID'],
    ['sceneId', '当前场次 ID'],
    ['selectedIds', '当前选中项'],
    ['contextRefs', '关联上下文引用'],
  ]
  for (const [key, label] of knownLabels) {
    const val = take(key)
    if (val !== null) {
      const text = formatUiStateScalar(val)
      if (text) lines.push(`- ${label}：${text}`)
    }
  }

  const extra = take('extra')
  if (isPlainJsonObject(extra)) {
    for (const key of Object.keys(extra).sort()) {
      const text = formatUiStateScalar(extra[key])
      if (text) lines.push(`- ${key}：${text}`)
    }
  }

  for (const key of Object.keys(canonical).sort()) {
    if (consumed.has(key)) continue
    const val = canonical[key]
    if (val === undefined || val === null) continue
    const text = formatUiStateScalar(val)
    if (text) lines.push(`- ${key}：${text}`)
  }

  if (lines.length === 0) return ''
  return [
    '[当前环境上下文（系统自动同步，仅反映当前界面与工作区状态）]',
    ...lines,
  ].join('\n')
}

export function summarizeToolResultContent(content, error, maxChars = 300) {
  const blocks = Array.isArray(content) ? content : []
  let text = blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text && error && typeof error === 'object') {
    text = String(error.reason || error.code || '').replace(/\s+/g, ' ').trim()
  }
  if (!text) return ''
  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(1, maxChars - 1))}…`
  }
  return text
}

function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let totalBytes = 0
    let aborted = false
    req.on('data', (c) => {
      if (aborted) return
      totalBytes += c.length
      if (totalBytes > maxBytes) {
        aborted = true
        req.pause()
        reject(new PayloadTooLargeError(maxBytes))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (aborted) return
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', (err) => {
      if (!aborted) reject(err)
    })
  })
}

/**
 * Consume a refresh response while the caller's AbortController deadline is still armed.
 * Bounding only `fetch()` would leave a stalled response body able to wedge the
 * single-flight refresh promise indefinitely.
 */
async function readRefreshResponse(res, signal) {
  if (res.status === 403 || res.status === 409) {
    await cancelResponseBody(res, signal)
    return { status: res.status, body: '' }
  }
  if (!res.ok) {
    const text = await readResponseText(res, signal).catch((error) => {
      if (signal?.aborted) throw signal.reason ?? error
      return ''
    })
    return { status: res.status, body: text.slice(0, 500) }
  }
  return { status: res.status, body: await readResponseText(res, signal) }
}

async function cancelResponseBody(res, signal) {
  const body = res.body
  if (!body) return
  try {
    await waitForWithAbort(body.cancel(), signal)
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    // Some WHATWG implementations expose an already-disturbed body. Its underlying
    // connection is then already released, so there is nothing further to cancel.
  }
}

async function readResponseText(res, signal) {
  if (!res.body) return res.text()
  const reader = res.body.getReader()
  const chunks = []
  let totalBytes = 0
  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await readStreamChunk(reader, signal)
      if (done) break
      chunks.push(value)
      totalBytes += value.byteLength
      if (totalBytes > MAX_TOKEN_REFRESH_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        throw new Error('delegated token refresh response body exceeds 1 MiB')
      }
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8')
  } finally {
    reader.releaseLock()
  }
}

function waitForWithAbort(promise, signal) {
  if (!signal) return promise
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function readStreamChunk(reader, signal) {
  if (!signal) return reader.read()
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reader.cancel(signal.reason).catch(() => {})
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
