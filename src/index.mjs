/**
 * Entrypoint for the standardized headless Cloud Agent DSH Worker.
 *
 * Mounts ONLY the minimal DeepSeek Harness Cordis kernel (~13 core services,
 * zero dsh-base, zero local fs/shell/ripgrep/PTY/SQLite) plus control-plane
 * HTTP persistence (with lease renewal heartbeat), LLM proxy adapters,
 * MCP tool bridge, read-only Skill progressive-disclosure bridge, and HTTP/NDJSON
 * worker gateway.
 */

import { Context } from '@deepseek-ai/cordis'
import * as timerPlugin from '@deepseek-ai/cordis-plugin-timer'
import * as llmPlugin from '@deepseek-ai/dsh-llm'
import * as llmRetryPlugin from '@deepseek-ai/dsh-llm-retry'
import * as sessionPlugin from '@deepseek-ai/dsh-session'
import * as sessionProjectionPlugin from '@deepseek-ai/dsh-session-projection'
import * as checkpointPolicyPlugin from '@deepseek-ai/dsh-session-checkpoint-policy'
import * as systemPromptPlugin from '@deepseek-ai/dsh-system-prompt'
import * as toolsPlugin from '@deepseek-ai/dsh-tools'
import * as toolRegistryNativePlugin from '@deepseek-ai/dsh-tool-registry-native'
import * as tokenMeterPlugin from '@deepseek-ai/dsh-token-meter'
import * as compactionPlugin from '@deepseek-ai/dsh-compaction-basic'
import * as agentPlugin from '@deepseek-ai/dsh-agent'
import * as agentLoopPlugin from '@deepseek-ai/dsh-agent-loop'

import { apply as applySessionHttp } from './plugins/session-http.mjs'
import { apply as applyLlmAdapters } from './plugins/llm-adapters.mjs'
import { CloudHttpWorker } from './plugins/http-worker.mjs'

function asPlugin(moduleNamespace) {
  return moduleNamespace.default ?? moduleNamespace
}

function parseBoolEnv(raw, fallback = false) {
  if (raw == null || raw === '') return fallback
  const normalized = String(raw).trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  return fallback
}

export async function startCloudWorker(options = {}) {
  const internalSecret = options.internalSecret ?? process.env.WORKER_INTERNAL_SECRET ?? ''
  const internalSecondarySecret = options.internalSecondarySecret ?? process.env.WORKER_INTERNAL_SECONDARY_SECRET ?? ''
  const allowInsecureNoSecret = options.allowInsecureNoSecret ?? parseBoolEnv(process.env.ALLOW_INSECURE_NO_SECRET, false)
  const mcpToolPrefix = options.mcpToolPrefix ?? process.env.MCP_TOOL_PREFIX ?? 'cloud'
  const enableVideoProposalTool = options.enableVideoProposalTool ?? parseBoolEnv(process.env.ENABLE_VIDEO_PROPOSAL_TOOL, false)

  if (!String(internalSecret).trim() && !allowInsecureNoSecret) {
    throw new Error(
      'WORKER_INTERNAL_SECRET is required (fail-closed). Set WORKER_INTERNAL_SECRET or explicitly set ALLOW_INSECURE_NO_SECRET=true for local development.',
    )
  }

  const ctx = new Context()

  await ctx.plugin(asPlugin(timerPlugin))
  await ctx.plugin(asPlugin(llmPlugin))
  await ctx.plugin(asPlugin(llmRetryPlugin))
  await ctx.plugin(asPlugin(sessionPlugin))
  await ctx.plugin(asPlugin(sessionProjectionPlugin))
  await ctx.plugin(asPlugin(systemPromptPlugin), {
    includeHarnessIdentity: false,
    includeRuntimeContext: false,
    personaPrefix:
      options.personaPrefix ??
      process.env.WORKER_PERSONA_PREFIX ??
      'You are a cloud AI assistant operating through scoped MCP tools and read-only skills provided by the control plane.',
  })
  await ctx.plugin(asPlugin(toolsPlugin))
  await ctx.plugin(asPlugin(toolRegistryNativePlugin))
  await ctx.plugin(asPlugin(tokenMeterPlugin))
  await ctx.plugin(asPlugin(compactionPlugin))
  await ctx.plugin(asPlugin(agentPlugin))
  await ctx.plugin(asPlugin(agentLoopPlugin), {
    maxParallelToolCalls: options.maxParallelToolCalls ?? Number(process.env.MAX_PARALLEL_TOOL_CALLS ?? 6),
    agents: [],
  })

  let persistence
  let llmState
  await ctx.plugin({
    name: 'dsh-cloud-session-http',
    apply(c) {
      persistence = applySessionHttp(c, {
        baseUrl: options.persistenceBaseUrl ?? process.env.PERSISTENCE_BASE_URL,
        internalSecret,
        workerId: options.workerId ?? process.env.WORKER_ID,
        leaseRenewIntervalMs: options.leaseRenewIntervalMs,
        fetchImpl: options.fetchImpl,
      })
    },
  })
  await ctx.plugin(asPlugin(checkpointPolicyPlugin))
  await ctx.plugin({
    name: 'dsh-cloud-llm-adapters',
    inject: ['llm'],
    apply(c) {
      llmState = applyLlmAdapters(c, {
        proxyBaseUrl: options.llmProxyBaseUrl ?? process.env.LLM_PROXY_BASE_URL,
        llmTimeoutMs: options.llmTimeoutMs ?? process.env.LLM_PROXY_TIMEOUT_MS,
        mcpToolPrefix,
        // v0.1.1：LLM 代理同时携带 Worker 共享密钥，控制面无需再信任用户委托 JWT。
        internalSecret,
        fetchImpl: options.fetchImpl,
      })
    },
  })

  const worker = new CloudHttpWorker(ctx, {
    port: options.port ?? Number(process.env.WORKER_PORT ?? 3100),
    host: options.host ?? process.env.WORKER_HOST ?? '0.0.0.0',
    internalSecret,
    internalSecondarySecret,
    allowInsecureNoSecret,
    idleEvictMs: options.idleEvictMs ?? Number(process.env.IDLE_EVICT_MS ?? 60_000),
    gracefulShutdownMs: options.gracefulShutdownMs ?? Number(process.env.GRACEFUL_SHUTDOWN_MS ?? 25_000),
    maxBodyBytes: options.maxBodyBytes ?? Number(process.env.MAX_BODY_BYTES ?? 1_048_576),
    maxConcurrentTurns: options.maxConcurrentTurns ?? process.env.MAX_CONCURRENT_TURNS,
    maxActiveHandles: options.maxActiveHandles ?? process.env.MAX_ACTIVE_HANDLES,
    defaultProvider: options.defaultProvider ?? process.env.DEFAULT_LLM_PROVIDER ?? 'cloud-demo',
    defaultModel: options.defaultModel ?? process.env.DEFAULT_LLM_MODEL ?? 'cloud-scripted-v1',
    llmProxyBaseUrl: options.llmProxyBaseUrl ?? process.env.LLM_PROXY_BASE_URL ?? '',
    skillsBaseUrl: options.skillsBaseUrl ?? process.env.SKILLS_BASE_URL,
    vfsBaseUrl: options.vfsBaseUrl ?? process.env.VFS_BASE_URL,
    mcpToolPrefix,
    enableVideoProposalTool,
    tokenRefreshLeadMs: options.tokenRefreshLeadMs,
    minRefreshDelayMs: options.minRefreshDelayMs,
    tokenRefreshTimeoutMs: options.tokenRefreshTimeoutMs,
    persistence,
    turnCredentials: llmState?.turnCredentials,
    llmProxy: llmState?.proxy,
    fetchImpl: options.fetchImpl,
  })
  if (llmState?.proxy) {
    llmState.proxy.onUnauthorized = (sessionId) => worker.refreshTurnAuth(sessionId)
  }
  const address = await worker.start()
  return { ctx, worker, address, persistence }
}

// Legacy backward-compatible alias preserved for early callers
export const startSceneMillWorker = startCloudWorker

if (import.meta.url === `file://${process.argv[1]}`) {
  const { ctx, worker, address } = await startCloudWorker()
  console.error(`[dsh-cloud-worker] listening on http://${address.address}:${address.port} (zero dsh-base, read-only ready)`)

  const shutdown = async (signal) => {
    console.error(`[dsh-cloud-worker] received ${signal}, draining active sessions...`)
    await worker.drainAndClose()
    await ctx.fiber.dispose()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}
