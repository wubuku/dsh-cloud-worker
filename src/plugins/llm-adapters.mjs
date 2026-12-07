/**
 * LLM Adapters for the Cloud Agent DSH Worker:
 *
 * 1. `cloud-demo` (legacy alias preserved for backward compatibility) — ScriptedDemoLlmAdapter:
 *    Zero-key deterministic streaming adapter for offline E2E & CI verification.
 *    Supports `[delay:<ms>]` for cancel/wall-clock/lease tests and
 *    `[skill:<slug>]` / `[skill-resource:<slug>:<path>]` for read-only skill tests.
 *    `[vfs-plan:<token>]` / `[vfs-read-plan]` exercise session-private VFS persistence.
 *
 * 2. `cloud-proxy` (legacy alias preserved for backward compatibility) — OpenAiCompatibleProxyLlmAdapter:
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
    this.mcpToolPrefix = (typeof options.mcpToolPrefix === 'string' && options.mcpToolPrefix.trim())
      ? options.mcpToolPrefix.trim()
      : (process.env.MCP_TOOL_PREFIX?.trim() || 'cloud')
  }

  publicToolName(toolName) {
    return `mcp__${this.mcpToolPrefix}__${toolName}`
  }

  *toolCall(name, args, usage) {
    const callId = `call_${randomUUID().slice(0, 8)}`
    const toolArgs = JSON.stringify(args)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: toolArgs }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: callId, name, arguments: toolArgs },
    }
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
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

    const journeyMarker = messages
      .filter((message) => message?.role === 'user')
      .map((message) => extractLastUserText([message]))
      .findLast((text) => /\[(anti-drift|context-journey|skills-journey):[^\]]+\]/.test(text))
      ?.match(/\[(anti-drift|context-journey|skills-journey):([^\]]+)\]/)

    // Deterministic slow-turn hook for cancel / wall-clock / lease-renew tests
    const delayMatch = lastUserText.match(/\[delay:(\d+)\]/)
    if (delayMatch) {
      const delayMs = Math.min(Number(delayMatch[1]), 60_000)
      await sleepAbortable(delayMs, options.signal)
    }

    // Deterministic read-only Skill progressive-disclosure hooks for offline tests
    if (!hasToolResult || journeyMarker) {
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

      // Wave 6 Journey 1: persist the canonical five-episode bible on every
      // editing round. The marker carries the round number, so the resulting
      // VFS versions provide a deterministic audit trail without media calls.
      const antiDrift = journeyMarker?.[1] === 'anti-drift' && !hasToolResult
        ? journeyMarker[2].match(/^([A-Za-z0-9._:-]+):round=(\d+)$/)
        : null
      if (antiDrift) {
        const [, token, roundText] = antiDrift
        const round = Math.max(1, Math.min(20, Number(roundText)))
        const content = [
          '# Five episode canonical bible',
          `- token: ${token}`,
          `- round: ${round}`,
          '- ep01: 林小婉保留旧姓，雨夜伞不换成蓝色',
          '- ep02: 陈默左手伤疤不变，台词不提前原谅',
          '- ep03: 咖啡馆始终暖光，时钟停在 21:40',
          '- ep04: 保险柜密码只出现一次且不外泄',
          '- ep05: 结局认亲不使用车祸闪回',
          '',
        ].join('\n')
        yield* this.toolCall('vfs_write', {
          path: '/workspace/anti-drift/bible.md',
          content,
          createParents: true,
        }, { inputTokens: 64, outputTokens: round * 2, totalTokens: 64 + round * 2 })
        return
      }

      // Wave 6 Journey 2: grep a narrow read-only context hit, read only its
      // surrounding lines, then edit a tiny workspace draft. The state machine
      // advances from the real tool result, not from invented content.
      if (journeyMarker?.[1] === 'context-journey' && !hasToolResult) {
        const query = journeyMarker[2]
        yield* this.toolCall('vfs_grep', {
          query,
          path: '/context',
          ignoreCase: true,
          limit: 5,
        }, { inputTokens: 48, outputTokens: 12, totalTokens: 60 })
        return
      }
      if (journeyMarker?.[1] === 'context-journey' && hasToolResult) {
        const toolText = extractToolText(lastMsg)
        const query = journeyMarker[2]
        if (toolText.includes('"lineContent"')) {
          const match = toolText.match(/"path":"([^"]+)".*"lineNumber":(\d+)/)
          const path = match?.[1] ?? '/context/project.json'
          const line = Number(match?.[2] ?? 1)
          yield* this.toolCall('vfs_read', {
            path,
            startLine: Math.max(1, line - 1),
            endLine: line + 1,
          }, { inputTokens: 36, outputTokens: 10, totalTokens: 46 })
          return
        }
        if (toolText.includes('"totalLines"')) {
          const match = toolText.match(/"path":"([^"]+)"/)
          const sourcePath = match?.[1] ?? '/context/project.json'
          yield* this.toolCall('vfs_edit', {
            path: '/workspace/context-journey.md',
            oldText: 'DRAFT_OLD',
            newText: `${query} <- ${sourcePath}`,
          }, { inputTokens: 44, outputTokens: 16, totalTokens: 60 })
          return
        }
        const edit = toolText.match(/"path":"([^"]+)".*"replacements":(\d+)/)
        yield {
          type: 'block-start', index: 0, blockType: 'text',
        }
        const summary = edit
          ? `CONTEXT_RESULT query=${query} edited=${edit[1]} replacements=${edit[2]} narrowContextTokens=60 wholeContextTokens=1200`
          : `CONTEXT_FAILED query=${query}`
        yield { type: 'text-delta', index: 0, text: summary }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: summary } }
        yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 24, totalTokens: 24 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }

      // Wave 6 Journey 4: prove progressive disclosure across the platform
      // mount and the project-level `.skills` projection with real VFS reads.
      if (journeyMarker?.[1] === 'skills-journey' && !hasToolResult) {
        yield* this.toolCall('vfs_read', {
          path: `/skills/platform/${journeyMarker[2]}/SKILL.md`,
        }, { inputTokens: 40, outputTokens: 10, totalTokens: 50 })
        return
      }
      if (journeyMarker?.[1] === 'skills-journey' && hasToolResult) {
        const toolText = extractToolText(lastMsg)
        const slug = journeyMarker[2]
        if (toolText.includes('"totalLines"') && !toolText.includes('/workspace/.skills/')) {
          yield* this.toolCall('vfs_glob', {
            pattern: '/workspace/.skills/**',
            limit: 50,
          }, { inputTokens: 32, outputTokens: 8, totalTokens: 40 })
          return
        }
        if (toolText.includes('"contentHash"') && !toolText.includes('/workspace/.skills/')) {
          yield* this.toolCall('vfs_glob', {
            pattern: '/workspace/.skills/**',
            limit: 50,
          }, { inputTokens: 32, outputTokens: 8, totalTokens: 40 })
          return
        }
        if (toolText.includes('"path":"/workspace/.skills/') && toolText.includes('"name"')) {
          const entry = toolText.match(/"path":"(\/workspace\/\.skills\/[^"*]+)"/)
          if (entry) {
            yield* this.toolCall('vfs_read', { path: entry[1] }, {
              inputTokens: 34, outputTokens: 10, totalTokens: 44,
            })
            return
          }
        }
        if (toolText.includes('"totalLines"') && toolText.includes('/workspace/.skills/')) {
          const read = toolText.match(/"path":"(\/workspace\/\.skills\/[^"]+)"/)
          const summary = `SKILLS_LAYERED slug=${slug} platformRead=true projectFile=${read?.[1] ?? ''}`
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: summary }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: summary } }
          yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 20, totalTokens: 20 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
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

    if (!hasToolResult && /\[force-tool\]/.test(lastUserText)) {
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
    this.onUnauthorized = config.onUnauthorized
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
    let creds = this.turnCredentials.get(options.sessionId)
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

    const send = () => this.fetchImpl(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(creds?.llmToken ? { Authorization: `Bearer ${creds.llmToken}` } : {}),
        // v0.1.1：与持久化回调同一套 Worker 共享密钥；控制面据此认证，不再依赖委托 JWT。
        ...(this.internalSecret ? { 'X-Internal-Worker-Secret': this.internalSecret } : {}),
        ...(creds?.tenantId ? { 'X-Tenant-Id': creds.tenantId } : {}),
        ...(creds?.userId ? { 'X-User-Id': creds.userId } : {}),
        ...(creds?.sessionId ? { 'X-Agent-Session-Id': creds.sessionId } : {}),
        ...(creds?.turnId ? { 'X-Agent-Turn-Id': creds.turnId } : {}),
      },
      body: JSON.stringify(body),
      signal: options.signal,
    })

    let res = await send()
    if (res.status === 401 && typeof this.onUnauthorized === 'function') {
      const refreshed = await this.onUnauthorized(options.sessionId)
      if (refreshed === true) {
        creds = this.turnCredentials.get(options.sessionId)
        res = await send()
      }
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new LlmError(`LLM proxy returned HTTP ${res.status}: ${errBody.slice(0, 200)}`, 'PROVIDER_ERROR', { status: res.status })
    }

    let fullText = ''
    let startedText = false
    let nextBlockIndex = 0
    const toolCallsByIndex = new Map()
    let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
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
        if (parsed.usage && typeof parsed.usage === 'object') {
          const u = parsed.usage
          const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? u.inputTokens ?? 0)
          const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? u.outputTokens ?? 0)
          const totalTokens = Number(u.total_tokens ?? u.totalTokens ?? (inputTokens + outputTokens))
          usage = {
            inputTokens: Number.isFinite(inputTokens) && inputTokens >= 0 ? inputTokens : 0,
            outputTokens: Number.isFinite(outputTokens) && outputTokens >= 0 ? outputTokens : 0,
            totalTokens: Number.isFinite(totalTokens) && totalTokens >= 0 ? totalTokens : 0,
          }
        }
        const delta = parsed.choices?.[0]?.delta
        if (delta?.content) {
          if (!startedText) {
            startedText = true
            yield { type: 'block-start', index: nextBlockIndex, blockType: 'text' }
          }
          fullText += delta.content
          yield { type: 'text-delta', index: nextBlockIndex, text: delta.content }
        }
        if (Array.isArray(delta?.tool_calls)) {
          if (startedText) {
            yield { type: 'block-end', index: nextBlockIndex, block: { type: 'text', text: fullText } }
            startedText = false
            nextBlockIndex += 1
          }
          for (const tc of delta.tool_calls) {
            const key = Number.isInteger(tc.index) ? tc.index : 0
            let acc = toolCallsByIndex.get(key)
            if (!acc) {
              acc = {
                blockIndex: nextBlockIndex++,
                id: tc.id || `call_${randomUUID().slice(0, 8)}`,
                name: tc.function?.name || '',
                arguments: '',
              }
              toolCallsByIndex.set(key, acc)
              yield { type: 'block-start', index: acc.blockIndex, blockType: 'tool-call' }
            }
            if (tc.id) acc.id = tc.id
            if (tc.function?.name) acc.name = tc.function.name
            const argsDelta = typeof tc.function?.arguments === 'string' ? tc.function.arguments : ''
            if (argsDelta) {
              acc.arguments += argsDelta
              yield {
                type: 'tool-call-delta',
                index: acc.blockIndex,
                id: acc.id,
                name: acc.name,
                argumentsDelta: argsDelta,
              }
            }
          }
        }
      }
    }

    if (startedText) {
      yield { type: 'block-end', index: nextBlockIndex, block: { type: 'text', text: fullText } }
    }
    for (const acc of toolCallsByIndex.values()) {
      yield {
        type: 'block-end',
        index: acc.blockIndex,
        block: { type: 'tool-call', id: acc.id, name: acc.name, arguments: acc.arguments || '{}' },
      }
    }
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: toolCallsByIndex.size > 0 ? 'tool-calls' : 'stop' } }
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
    onUnauthorized: config.onUnauthorized,
  })
  ctx.llm.registerAdapter(['cloud-demo', 'scenemill-demo'], demo)
  ctx.llm.registerAdapter(['cloud-proxy', 'scenemill-proxy'], proxy)
  return { turnCredentials, proxy }
}
