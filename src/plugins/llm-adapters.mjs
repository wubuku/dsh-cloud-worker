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
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'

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

    let nextBlockIndex = 0
    if (!hasToolResult) {
      const reasoningMatch = lastUserText.match(/\[reasoning(?::([^\]]+))?\]/)
      if (reasoningMatch) {
        const reasoningText = (reasoningMatch[1] || '分析当前上下文并规划执行步骤。').trim()
        const rIdx = nextBlockIndex++
        yield { type: 'block-start', index: rIdx, blockType: 'reasoning' }
        const rChunks = reasoningText.match(/.{1,12}/g) ?? [reasoningText]
        for (const part of rChunks) {
          options.signal?.throwIfAborted()
          await sleepAbortable(5, options.signal)
          yield { type: 'reasoning-delta', index: rIdx, text: part }
        }
        yield { type: 'block-end', index: rIdx, block: { type: 'reasoning', text: reasoningText } }
      }
    }

    if (!hasToolResult) {
      const mcpMatch = lastUserText.match(/\[mcp:([A-Za-z0-9_.-]+)(?::(\{[\s\S]*?\}))?\]/)
      if (mcpMatch) {
        const rawToolName = mcpMatch[1]
        let parsedArgs = {}
        if (mcpMatch[2]) {
          try {
            const candidate = JSON.parse(mcpMatch[2])
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
              parsedArgs = candidate
            }
          } catch {
            parsedArgs = {}
          }
        }
        const toolName = this.publicToolName(rawToolName)
        const toolArgs = JSON.stringify(parsedArgs)
        const callId = `call_${randomUUID().slice(0, 8)}`
        const tIdx = nextBlockIndex++
        yield { type: 'block-start', index: tIdx, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: tIdx, id: callId, name: toolName, argumentsDelta: toolArgs }
        yield {
          type: 'block-end',
          index: tIdx,
          block: { type: 'tool-call', id: callId, name: toolName, arguments: toolArgs },
        }
        yield { type: 'usage', usage: { inputTokens: 320, outputTokens: 48, totalTokens: 368 } }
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
      const tIdx = nextBlockIndex++
      yield { type: 'block-start', index: tIdx, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: tIdx, id: callId, name: toolName, argumentsDelta: toolArgs }
      yield {
        type: 'block-end',
        index: tIdx,
        block: { type: 'tool-call', id: callId, name: toolName, arguments: toolArgs },
      }
      yield { type: 'usage', usage: { inputTokens: 420, outputTokens: 64, totalTokens: 484 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    const summary = hasToolResult
      ? `已完成工具调用。返回结果：${extractToolText(lastMsg)}`
      : `收到你的指令：「${lastUserText}」。`

    const textIdx = nextBlockIndex++
    yield { type: 'block-start', index: textIdx, blockType: 'text' }
    const chunks = summary.match(/.{1,12}/g) ?? [summary]
    for (const part of chunks) {
      options.signal?.throwIfAborted()
      await sleepAbortable(5, options.signal)
      yield { type: 'text-delta', index: textIdx, text: part }
    }
    yield { type: 'block-end', index: textIdx, block: { type: 'text', text: summary } }
    yield { type: 'usage', usage: { inputTokens: 680, outputTokens: 120, totalTokens: 800 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * Node native http/https streaming fetch wrapper with explicit long-stream timeout
 * (default 600s) so slow reasoning models (>300s TTFT or body gap) are never
 * prematurely terminated by Node 22 undici's hardcoded 300s headersTimeout/bodyTimeout.
 */
export function nativeLongStreamFetch(urlStr, init = {}, timeoutMs = 600_000) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr)
    const transport = url.protocol === 'https:' ? https : http
    const signal = init.signal
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const req = transport.request(url, {
      method: init.method || 'POST',
      headers: init.headers || {},
      timeout: timeoutMs,
    }, (res) => {
      const webStream = Readable.toWeb(res)
      const headers = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(', '))
        else if (v !== undefined) headers.set(k, String(v))
      }
      const response = new Response(webStream, {
        status: res.statusCode ?? 500,
        statusText: res.statusMessage ?? '',
        headers,
      })
      if (signal) {
        const onAbort = () => {
          res.destroy(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          req.destroy()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        res.once('close', () => signal.removeEventListener('abort', onAbort))
      }
      resolve(response)
    })
    req.on('timeout', () => {
      req.destroy(new Error(`LLM proxy request timed out after ${timeoutMs}ms`))
    })
    req.on('error', reject)
    if (signal) {
      const onAbort = () => {
        req.destroy(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      req.once('close', () => signal.removeEventListener('abort', onAbort))
    }
    if (init.body != null) req.write(init.body)
    req.end()
  })
}

export class OpenAiCompatibleProxyLlmAdapter extends LlmAdapter {
  constructor(config) {
    super()
    this.defaultBaseUrl = config.proxyBaseUrl || ''
    this.customFetchImpl = config.fetchImpl ?? null
    const parsedTimeout = Number(config.llmTimeoutMs ?? process.env.LLM_PROXY_TIMEOUT_MS ?? 600_000)
    this.llmTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 600_000
    this.turnCredentials = config.turnCredentials
    this.internalSecret = config.internalSecret ?? process.env.WORKER_INTERNAL_SECRET ?? ''
    this.onUnauthorized = config.onUnauthorized
    this.inFlightCount = 0
  }

  providerInfo(provider) {
    return { id: provider, name: 'Control-Plane Internal LLM Proxy' }
  }

  async resolveModel(provider, model) {
    const parsedDefaultMaxTokens = Number(process.env.LLM_DEFAULT_MAX_TOKENS)
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: 128000 },
      defaultMaxTokens: Number.isFinite(parsedDefaultMaxTokens) && parsedDefaultMaxTokens > 0
        ? parsedDefaultMaxTokens
        : 16384,
      inputModalities: ['text'],
    }
  }

  async *stream(options) {
    let creds = this.turnCredentials.get(options.sessionId)
    const baseUrl = (creds?.llmProxyUrl || this.defaultBaseUrl).replace(/\/+$/, '')
    if (!baseUrl) {
      throw new LlmError('cloud-proxy requires llmProxyUrl in turn delegatedAuth or LLM_PROXY_BASE_URL', 'INVALID_CREDENTIAL')
    }

    const llmOptions = creds?.llmOptions && typeof creds.llmOptions === 'object' ? creds.llmOptions : null
    const isConverging = creds?.convergenceRef?.current === true
    let openAiMessages = toOpenAiMessages(options.messages ?? [])
    if (typeof llmOptions?.systemPrompt === 'string' && llmOptions.systemPrompt.trim().length > 0) {
      const customSys = llmOptions.systemPrompt.trim()
      if (openAiMessages.length > 0 && openAiMessages[0].role === 'system') {
        openAiMessages[0] = {
          role: 'system',
          content: llmOptions.replaceSystemPrompt === true || !openAiMessages[0].content
            ? customSys
            : `${customSys}\n\n${openAiMessages[0].content}`,
        }
      } else {
        openAiMessages.unshift({ role: 'system', content: customSys })
      }
    }

    const includeTools = !isConverging && Array.isArray(options.tools) && options.tools.length > 0
    if (!includeTools) {
      openAiMessages = flattenToolHistoryForNoTools(openAiMessages)
    }
    const effectiveMaxTokens = (Number.isInteger(llmOptions?.maxTokens) && llmOptions.maxTokens > 0)
      ? llmOptions.maxTokens
      : options.maxTokens
    const shouldAttachResponseFormat = llmOptions?.responseFormat != null
      && (!includeTools || llmOptions.applyResponseFormatWithTools === true)

    const body = {
      model: options.model,
      messages: openAiMessages,
      stream: true,
      ...(effectiveMaxTokens ? { max_tokens: effectiveMaxTokens } : {}),
      ...(typeof llmOptions?.temperature === 'number' && Number.isFinite(llmOptions.temperature)
        ? { temperature: llmOptions.temperature }
        : {}),
      ...(typeof llmOptions?.topP === 'number' && Number.isFinite(llmOptions.topP)
        ? { top_p: llmOptions.topP }
        : {}),
      ...(typeof llmOptions?.reasoningEffort === 'string' && llmOptions.reasoningEffort.trim()
        ? { reasoning_effort: llmOptions.reasoningEffort.trim() }
        : {}),
      ...(llmOptions?.thinkingControl && typeof llmOptions.thinkingControl === 'object'
        ? { thinking_control: llmOptions.thinkingControl }
        : {}),
      ...(shouldAttachResponseFormat ? { response_format: llmOptions.responseFormat } : {}),
      ...(includeTools
        ? {
            tools: options.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    }

    const transportFetch = this.customFetchImpl
      ?? ((url, init) => nativeLongStreamFetch(url, init, this.llmTimeoutMs))

    const send = () => transportFetch(`${baseUrl}/v1/chat/completions`, {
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

    this.inFlightCount += 1
    let res
    try {
      res = await send()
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
    } catch (err) {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1)
      throw err
    }

    let fullReasoning = ''
    let startedReasoning = false
    let reasoningBlockIndex = -1
    let fullText = ''
    let startedText = false
    let textBlockIndex = -1
    let nextBlockIndex = 0
    const toolCallsByIndex = new Map()
    let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    function* closeReasoning() {
      if (!startedReasoning) return
      yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: fullReasoning } }
      startedReasoning = false
      fullReasoning = ''
      reasoningBlockIndex = -1
    }

    function* closeText() {
      if (!startedText) return
      yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: fullText } }
      startedText = false
      fullText = ''
      textBlockIndex = -1
    }

    let streamCompleted = false
    let upstreamFinishReason = null

    function* processSseLine(rawLine) {
      const line = rawLine.trim()
      if (!line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (payload === '[DONE]' || !payload) return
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
      const choice0 = parsed.choices?.[0]
      if (typeof choice0?.finish_reason === 'string' && choice0.finish_reason) {
        upstreamFinishReason = choice0.finish_reason
      }
      const delta = choice0?.delta
      const reasoningDelta = typeof delta?.reasoning_content === 'string'
        ? delta.reasoning_content
        : (typeof delta?.reasoning === 'string' ? delta.reasoning : '')
      if (reasoningDelta) {
        yield* closeText()
        if (!startedReasoning) {
          startedReasoning = true
          reasoningBlockIndex = nextBlockIndex++
          yield { type: 'block-start', index: reasoningBlockIndex, blockType: 'reasoning' }
        }
        fullReasoning += reasoningDelta
        yield { type: 'reasoning-delta', index: reasoningBlockIndex, text: reasoningDelta }
      }
      if (delta?.content) {
        yield* closeReasoning()
        if (!startedText) {
          startedText = true
          textBlockIndex = nextBlockIndex++
          yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
        }
        fullText += delta.content
        yield { type: 'text-delta', index: textBlockIndex, text: delta.content }
      }
      if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) {
        yield* closeReasoning()
        yield* closeText()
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

    try {
      while (true) {
        options.signal?.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) {
          streamCompleted = true
          buffer += decoder.decode()
          if (buffer.trim()) {
            yield* processSseLine(buffer)
          }
          break
        }
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const rawLine of lines) {
          yield* processSseLine(rawLine)
        }
      }
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1)
      if (!streamCompleted) {
        await reader.cancel(options.signal?.reason).catch(() => {})
      }
      reader.releaseLock()
    }

    yield* closeReasoning()
    yield* closeText()
    for (const acc of toolCallsByIndex.values()) {
      yield {
        type: 'block-end',
        index: acc.blockIndex,
        block: { type: 'tool-call', id: acc.id, name: acc.name, arguments: acc.arguments || '{}' },
      }
    }
    yield { type: 'usage', usage }
    const finishKind = toolCallsByIndex.size > 0
      ? 'tool-calls'
      : (upstreamFinishReason === 'length' ? 'length' : 'stop')
    yield { type: 'finish', reason: { kind: finishKind } }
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

function extractMessageText(msg) {
  const blocks = Array.isArray(msg?.content) ? msg.content : []
  return blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

/**
 * Convert DSH conversation messages to OpenAI Chat Completions format while
 * preserving structured `assistant.tool_calls` and paired `tool.tool_call_id`.
 *
 * Defensive pairing guarantee:
 * - Orphan `tool` messages (no matching pending `assistant.tool_calls` id) are
 *   downgraded to `user` text messages so upstream OpenAI-compatible gateways
 *   never reject the turn with HTTP 400.
 * - Unclosed `assistant.tool_calls` (missing one or more paired `tool` results
 *   before the next non-tool message or end of array) are downgraded to plain
 *   text along with any partially-matched `tool` entries.
 * - `reasoning` blocks are never injected into `assistant.content`.
 */
export function toOpenAiMessages(messages) {
  const out = []
  let activeGroup = null

  const flushUnclosedGroup = () => {
    if (!activeGroup) return
    if (activeGroup.pendingIds.size > 0) {
      const assistantMsg = out[activeGroup.assistantIdx]
      const callNames = [...activeGroup.nameById.values()].filter(Boolean).join(', ')
      const fallbackText = assistantMsg.content || (callNames ? `[tool_calls: ${callNames}]` : '')
      out[activeGroup.assistantIdx] = { role: 'assistant', content: fallbackText }
      for (const idx of activeGroup.toolIndices) {
        const tm = out[idx]
        out[idx] = {
          role: 'user',
          content: `[tool_result${tm.name ? ` ${tm.name}` : ''}] ${tm.content ?? ''}`,
        }
      }
    }
    activeGroup = null
  }

  for (const msg of messages ?? []) {
    if (!msg) continue
    const role = msg.role
    if (role !== 'tool') {
      flushUnclosedGroup()
    }

    if (role === 'system' || role === 'developer') {
      out.push({ role: 'system', content: extractMessageText(msg) })
      continue
    }

    if (role === 'user') {
      out.push({ role: 'user', content: extractMessageText(msg) })
      continue
    }

    if (role === 'assistant') {
      const blocks = Array.isArray(msg.content) ? msg.content : []
      const text = extractMessageText(msg)
      const toolCalls = []
      const pendingIds = new Set()
      const nameById = new Map()
      for (const b of blocks) {
        if (b?.type !== 'tool-call') continue
        const id = String(b.id ?? '').trim()
        const fnName = String(b.name ?? '').trim()
        if (!id || !fnName) continue
        const args = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {})
        toolCalls.push({
          id,
          type: 'function',
          function: { name: fnName, arguments: args },
        })
        pendingIds.add(id)
        nameById.set(id, fnName)
      }
      if (toolCalls.length > 0) {
        const assistantIdx = out.length
        out.push({
          role: 'assistant',
          content: text.length > 0 ? text : null,
          tool_calls: toolCalls,
        })
        activeGroup = { assistantIdx, pendingIds, nameById, toolIndices: [] }
      } else {
        out.push({ role: 'assistant', content: text })
      }
      continue
    }

    if (role === 'tool') {
      const callId = String(msg.toolCallId ?? msg.source?.callId ?? msg.callId ?? '').trim()
      const text = extractMessageText(msg)
      if (activeGroup && callId && activeGroup.pendingIds.has(callId)) {
        const toolName = activeGroup.nameById.get(callId) || (typeof msg.name === 'string' ? msg.name.trim() : '')
        activeGroup.pendingIds.delete(callId)
        activeGroup.toolIndices.push(out.length)
        out.push({
          role: 'tool',
          tool_call_id: callId,
          ...(toolName ? { name: toolName } : {}),
          content: text,
        })
        if (activeGroup.pendingIds.size === 0) {
          activeGroup = null
        }
      } else {
        const toolName = typeof msg.name === 'string' ? msg.name.trim() : ''
        out.push({
          role: 'user',
          content: `[tool_result${toolName ? ` ${toolName}` : ''}] ${text}`,
        })
      }
      continue
    }

    out.push({ role: String(role || 'user'), content: extractMessageText(msg) })
  }

  flushUnclosedGroup()
  return out
}

/**
 * Flatten `assistant.tool_calls` and `role: 'tool'` messages into plain
 * `<VFS_LOOKUP_NOTES>` user messages whenever `tools` is omitted from the
 * outbound request (for example on the final tool-free convergence step).
 *
 * OpenAI-compatible gateways and Spring AI reject requests that include
 * structured tool-call history without a matching `tools` specification.
 */
export function flattenToolHistoryForNoTools(openAiMessages) {
  const out = []
  const callNameById = new Map()
  let pendingNotes = []

  const flushNotes = () => {
    if (pendingNotes.length === 0) return
    out.push({
      role: 'user',
      content: `<VFS_LOOKUP_NOTES>\n${pendingNotes.join('\n\n')}\n</VFS_LOOKUP_NOTES>`,
    })
    pendingNotes = []
  }

  for (const msg of openAiMessages ?? []) {
    if (!msg) continue
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        const id = String(tc?.id ?? '').trim()
        const fnName = String(tc?.function?.name ?? '').trim()
        if (id && fnName) callNameById.set(id, fnName)
      }
      if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
        flushNotes()
        out.push({ role: 'assistant', content: msg.content })
      }
      continue
    }

    if (msg.role === 'tool') {
      const callId = String(msg.tool_call_id ?? '').trim()
      const name = (typeof msg.name === 'string' && msg.name.trim())
        || (callId ? callNameById.get(callId) : '')
        || 'tool'
      const body = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '')
      pendingNotes.push(`[${name}]\n${body}`)
      continue
    }

    flushNotes()
    out.push(msg)
  }

  flushNotes()
  return out
}

export const name = 'dsh-cloud-llm-adapters'

export function apply(ctx, config = {}) {
  const turnCredentials = new Map()
  const demo = new ScriptedDemoLlmAdapter({ mcpToolPrefix: config.mcpToolPrefix })
  const proxy = new OpenAiCompatibleProxyLlmAdapter({
    proxyBaseUrl: config.proxyBaseUrl || process.env.LLM_PROXY_BASE_URL || '',
    fetchImpl: config.fetchImpl,
    llmTimeoutMs: config.llmTimeoutMs,
    turnCredentials,
    internalSecret: config.internalSecret ?? process.env.WORKER_INTERNAL_SECRET ?? '',
    onUnauthorized: config.onUnauthorized,
  })
  ctx.llm.registerAdapter(['cloud-demo', 'scenemill-demo'], demo)
  ctx.llm.registerAdapter(['cloud-proxy', 'scenemill-proxy'], proxy)
  return { turnCredentials, proxy }
}
