/**
 * LLM Adapters for the Cloud Agent DSH Worker:
 *
 * 1. `cloud-demo` (alias: `scenemill-demo`) — ScriptedDemoLlmAdapter:
 *    Zero-key deterministic streaming adapter for offline E2E & CI verification.
 *    Supports `[delay:<ms>]` for cancel/wall-clock/lease tests and
 *    `[skill:<slug>]` / `[skill-resource:<slug>:<path>]` for read-only skill tests.
 *    `[vfs-plan:<token>]` / `[vfs-read-plan]` exercise session-private VFS persistence.
 *
 * 2. `cloud-proxy` (alias: `scenemill-proxy`) — OpenAiCompatibleProxyLlmAdapter:
 *    Streams OpenAI-compatible SSE from the control plane's internal LLM proxy
 *    so upstream provider API keys never live inside the Worker container.
 */

import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'

async function sleepAbortable(ms, signal) {
  if (ms <= 0) return
  signal?.throwIfAborted()
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class ScriptedDemoLlmAdapter extends LlmAdapter {
  constructor(options = {}) {
    super()
    this.mcpToolPrefix = options.mcpToolPrefix
      ?? process.env.MCP_TOOL_PREFIX
      ?? 'scenemill'
  }

  publicToolName(toolName) {
    return `mcp__${this.mcpToolPrefix}__${toolName}`
  }

  providerInfo(provider) {
    return { id: provider, name: 'Cloud Worker Scripted Demo LLM (Offline)' }
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: 128000 },
      defaultMaxTokens: 4096,
      inputModalities: ['text'],
    }
  }

  async *stream(options) {
    options.signal?.throwIfAborted()
    const messages = options.messages ?? []
    const lastMsg = messages[messages.length - 1]
    const lastUserText = extractLastUserText(messages)
    const hasToolResult = lastMsg?.role === 'tool'

    // Deterministic slow-turn hook for cancel / wall-clock / lease-renew tests
    const delayMatch = lastUserText.match(/\[delay:(\d+)\]/)
    if (delayMatch) {
      const delayMs = Math.min(Number(delayMatch[1]), 60_000)
      await sleepAbortable(delayMs, options.signal)
    }

    // Deterministic read-only Skill progressive-disclosure hooks for offline tests
    if (!hasToolResult) {
      const planWriteMatch = lastUserText.match(/\[vfs-plan:([A-Za-z0-9._:-]+)\]/)
      if (planWriteMatch) {
        const callId = `call_${randomUUID().slice(0, 8)}`
        const toolArgs = JSON.stringify({
          path: '/session/plan.md',
          content: `# Resume plan\n\n${planWriteMatch[1]}\n`,
          createParents: true,
        })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'vfs_write', argumentsDelta: toolArgs }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: callId, name: 'vfs_write', arguments: toolArgs },
        }
        yield { type: 'usage', usage: { inputTokens: 280, outputTokens: 44, totalTokens: 324 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      if (/\[vfs-read-plan\]/.test(lastUserText)) {
        const callId = `call_${randomUUID().slice(0, 8)}`
        const toolArgs = JSON.stringify({ path: '/session/plan.md' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'vfs_read', argumentsDelta: toolArgs }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: callId, name: 'vfs_read', arguments: toolArgs },
        }
        yield { type: 'usage', usage: { inputTokens: 260, outputTokens: 36, totalTokens: 296 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      const autoCutMatch = lastUserText.match(
        /\[autocut:(workspace|compile|start):([^:\]]+)(?::([a-z0-9-]+))?\]/,
      )
      if (autoCutMatch) {
        const action = autoCutMatch[1]
        const episodeId = autoCutMatch[2].trim()
        const skillSlug = autoCutMatch[3] || 'episode-auto-cut-drama'
        const toolName = this.publicToolName(`scenemill_episode_auto_cut_${action === 'workspace' ? 'workspace_get' : action}`)
        const toolArgs = JSON.stringify(
          action === 'workspace'
            ? { episodeId }
            : {
                episodeId,
                idempotencyKey: `autocut-demo-${action}-${randomUUID().slice(0, 8)}`,
                skillSlug,
                ...(action === 'start' ? { executionMode: 'DIRECT_RENDER' } : {}),
              },
        )
        const callId = `call_${randomUUID().slice(0, 8)}`
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: toolArgs }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: callId, name: toolName, arguments: toolArgs },
        }
        yield { type: 'usage', usage: { inputTokens: 360, outputTokens: 52, totalTokens: 412 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      const skillResMatch = lastUserText.match(/\[skill-resource:([a-z0-9-]+):([^\]]+)\]/)
      if (skillResMatch) {
        const callId = `call_${randomUUID().slice(0, 8)}`
        const toolArgs = JSON.stringify({ name: skillResMatch[1], path: skillResMatch[2] })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'read_skill_resource', argumentsDelta: toolArgs }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: callId, name: 'read_skill_resource', arguments: toolArgs },
        }
        yield { type: 'usage', usage: { inputTokens: 320, outputTokens: 48, totalTokens: 368 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      const skillMatch = lastUserText.match(/\[skill:([a-z0-9-]+)\]/)
      if (skillMatch) {
        const callId = `call_${randomUUID().slice(0, 8)}`
        const toolArgs = JSON.stringify({ name: skillMatch[1] })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'load_skill', argumentsDelta: toolArgs }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: callId, name: 'load_skill', arguments: toolArgs },
        }
        yield { type: 'usage', usage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
    }

    if (!hasToolResult && /角色|对白|剧本|分镜|视频|生成|script|character|video/i.test(lastUserText)) {
      const wantsVideo = /生成视频|提交视频|video/i.test(lastUserText)
      const toolName = wantsVideo
        ? 'propose_video_generation'
        : this.publicToolName('scenemill_character_list')
      const toolArgs = wantsVideo
        ? JSON.stringify({
            storyboardPanelId: 'panel-ep03-s01',
            publicModelId: 'seedance-2.0-pro',
            durationSeconds: 5,
            visualPrompt: '特写镜头，咖啡馆暖光，林小婉微笑点头并说出对白。',
            estimatedCredits: 35,
          })
        : JSON.stringify({ projectId: 'proj-demo-001' })

      const callId = `call_${randomUUID().slice(0, 8)}`
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: toolArgs }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: callId, name: toolName, arguments: toolArgs },
      }
      yield { type: 'usage', usage: { inputTokens: 420, outputTokens: 64, totalTokens: 484 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    const summary = hasToolResult
      ? `已完成工具调用。返回结果：${extractToolText(lastMsg)}`
      : `收到你的指令：「${lastUserText}」。`

    yield { type: 'block-start', index: 0, blockType: 'text' }
    const chunks = summary.match(/.{1,12}/g) ?? [summary]
    for (const part of chunks) {
      options.signal?.throwIfAborted()
      await sleepAbortable(5, options.signal)
      yield { type: 'text-delta', index: 0, text: part }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: summary } }
    yield { type: 'usage', usage: { inputTokens: 680, outputTokens: 120, totalTokens: 800 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export class OpenAiCompatibleProxyLlmAdapter extends LlmAdapter {
  constructor(config) {
    super()
    this.defaultBaseUrl = config.proxyBaseUrl || ''
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
    this.turnCredentials = config.turnCredentials
    this.internalSecret = config.internalSecret ?? process.env.WORKER_INTERNAL_SECRET ?? ''
  }

  providerInfo(provider) {
    return { id: provider, name: 'Control-Plane Internal LLM Proxy' }
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: 128000 },
      defaultMaxTokens: 4096,
      inputModalities: ['text'],
    }
  }

  async *stream(options) {
    const creds = this.turnCredentials.get(options.sessionId)
    const baseUrl = (creds?.llmProxyUrl || this.defaultBaseUrl).replace(/\/+$/, '')
    if (!baseUrl) {
      throw new LlmError('cloud-proxy requires llmProxyUrl in turn delegatedAuth or LLM_PROXY_BASE_URL', 'INVALID_CREDENTIAL')
    }

    const openAiMessages = options.messages.map(toOpenAiMessage)
    const body = {
      model: options.model,
      messages: openAiMessages,
      stream: true,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      ...(options.tools?.length
        ? {
            tools: options.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    }

    const res = await this.fetchImpl(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(creds?.llmToken ? { Authorization: `Bearer ${creds.llmToken}` } : {}),
        // v0.1.1：与持久化回调同一套 Worker 共享密钥；控制面据此认证，不再依赖委托 JWT。
        ...(this.internalSecret ? { 'X-Internal-Worker-Secret': this.internalSecret } : {}),
        ...(creds?.tenantId ? { 'X-Tenant-Id': creds.tenantId } : {}),
        ...(creds?.userId ? { 'X-User-Id': creds.userId } : {}),
      },
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new LlmError(`LLM proxy returned HTTP ${res.status}: ${errBody.slice(0, 200)}`, 'PROVIDER_ERROR', { status: res.status })
    }

    let fullText = ''
    let startedText = false
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      options.signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') continue
        const parsed = JSON.parse(payload)
        const delta = parsed.choices?.[0]?.delta
        if (delta?.content) {
          if (!startedText) {
            startedText = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          fullText += delta.content
          yield { type: 'text-delta', index: 0, text: delta.content }
        }
      }
    }

    if (startedText) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: fullText } }
    }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractLastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'user') continue
    const blocks = Array.isArray(messages[i].content) ? messages[i].content : []
    return blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  }
  return ''
}

function extractToolText(msg) {
  const blocks = Array.isArray(msg?.content) ? msg.content : []
  return blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 400)
}

function toOpenAiMessage(msg) {
  const text = (Array.isArray(msg.content) ? msg.content : [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
  return { role: msg.role === 'developer' ? 'system' : msg.role, content: text }
}

export const name = 'dsh-cloud-llm-adapters'

export function apply(ctx, config = {}) {
  const turnCredentials = new Map()
  const demo = new ScriptedDemoLlmAdapter({ mcpToolPrefix: config.mcpToolPrefix })
  const proxy = new OpenAiCompatibleProxyLlmAdapter({
    proxyBaseUrl: config.proxyBaseUrl || process.env.LLM_PROXY_BASE_URL || '',
    fetchImpl: config.fetchImpl,
    turnCredentials,
    internalSecret: config.internalSecret ?? process.env.WORKER_INTERNAL_SECRET ?? '',
  })
  ctx.llm.registerAdapter(['cloud-demo', 'scenemill-demo'], demo)
  ctx.llm.registerAdapter(['cloud-proxy', 'scenemill-proxy'], proxy)
  return { turnCredentials }
}
