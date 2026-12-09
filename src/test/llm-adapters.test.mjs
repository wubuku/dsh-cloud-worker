import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureRuntimeLinks } from '../../scripts/link-runtime.mjs'
import {
  OpenAiCompatibleProxyLlmAdapter,
  ScriptedDemoLlmAdapter,
  toOpenAiMessages,
} from '../plugins/llm-adapters.mjs'
import { summarizeToolResultContent } from '../plugins/http-worker.mjs'

ensureRuntimeLinks()

async function firstToolCall(adapter, messages) {
  let toolBlock
  for await (const chunk of adapter.stream({ messages })) {
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') toolBlock = chunk.block
    if (chunk.type === 'usage') {
      return { toolBlock, usage: chunk.usage }
    }
  }
  return { toolBlock, usage: undefined }
}

async function finalText(adapter, messages) {
  let text = ''
  let usage
  for await (const chunk of adapter.stream({ messages })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'usage') usage = chunk.usage
  }
  return { text, usage }
}

test('deterministic journeys drive anti-drift, narrow context edit, and layered skills', async () => {
  const adapter = new ScriptedDemoLlmAdapter()
  const user = (text) => ({
    role: 'user',
    content: [{ type: 'text', text }],
  })
  const tool = (text) => ({
    role: 'tool',
    content: [{ type: 'text', text }],
  })

  const antiDrift = await firstToolCall(adapter, [
    user('[anti-drift:vfs-e2e:round=1] 更新五集设定圣经'),
    user('[anti-drift:vfs-e2e:round=20] 更新五集设定圣经'),
  ])
  assert.equal(antiDrift.toolBlock.name, 'vfs_write')
  assert.equal(JSON.parse(antiDrift.toolBlock.arguments).path, '/workspace/anti-drift/bible.md')
  assert.match(JSON.parse(antiDrift.toolBlock.arguments).content, /round: 20/)
  assert.equal(antiDrift.usage.totalTokens, 104)

  const grep = await firstToolCall(adapter, [
    user('[context-journey:保险柜密码] 只找相关上下文并改草稿'),
  ])
  assert.equal(grep.toolBlock.name, 'vfs_grep')
  assert.equal(JSON.parse(grep.toolBlock.arguments).path, '/context')

  const slice = await firstToolCall(adapter, [
    user('[context-journey:保险柜密码] 只找相关上下文并改草稿'),
    tool('{"query":"保险柜密码","matches":[{"path":"/context/episodes/ep04/outline.md","lineNumber":18,"lineContent":"保险柜密码"}],"truncated":false}'),
  ])
  assert.equal(slice.toolBlock.name, 'vfs_read')
  const sliceArgs = JSON.parse(slice.toolBlock.arguments)
  assert.equal(sliceArgs.path, '/context/episodes/ep04/outline.md')
  assert.equal(sliceArgs.startLine, 17)
  assert.equal(sliceArgs.endLine, 19)

  const edit = await firstToolCall(adapter, [
    user('[context-journey:保险柜密码] 只找相关上下文并改草稿'),
    tool('{"path":"/context/episodes/ep04/outline.md","content":"上下文","version":1,"startLine":17,"endLine":19,"totalLines":24,"truncated":false}'),
  ])
  assert.equal(edit.toolBlock.name, 'vfs_edit')
  const editArgs = JSON.parse(edit.toolBlock.arguments)
  assert.equal(editArgs.path, '/workspace/context-journey.md')
  assert.equal(editArgs.oldText, 'DRAFT_OLD')
  assert.match(editArgs.newText, /保险柜密码 <- \/context\/episodes\/ep04\/outline\.md/)

  const completion = await finalText(adapter, [
    user('[context-journey:保险柜密码] 只找相关上下文并改草稿'),
    tool('{"path":"/workspace/context-journey.md","previousVersion":1,"newVersion":2,"replacements":1}'),
  ])
  assert.match(completion.text, /CONTEXT_RESULT query=保险柜密码/)
  assert.match(completion.text, /narrowContextTokens=60 wholeContextTokens=1200/)

  const platformRead = await firstToolCall(adapter, [
    user('[skills-journey:vfs-hot-skill] 分层检索技能'),
  ])
  assert.equal(platformRead.toolBlock.name, 'vfs_read')
  assert.equal(JSON.parse(platformRead.toolBlock.arguments).path, '/skills/platform/vfs-hot-skill/SKILL.md')

  const projectGlob = await firstToolCall(adapter, [
    user('[skills-journey:vfs-hot-skill] 分层检索技能'),
    tool('{"path":"/skills/platform/vfs-hot-skill/SKILL.md","content":"技能","startLine":1,"endLine":1,"totalLines":1}'),
  ])
  assert.equal(projectGlob.toolBlock.name, 'vfs_glob')
  assert.equal(JSON.parse(projectGlob.toolBlock.arguments).pattern, '/workspace/.skills/**')

  const projectRead = await firstToolCall(adapter, [
    user('[skills-journey:vfs-hot-skill] 分层检索技能'),
    tool('{"path":"/workspace/.skills/**","entries":[{"path":"/workspace/.skills/vfs-hot-skill.md","name":"vfs-hot-skill.md","type":"FILE"}]}'),
  ])
  assert.equal(projectRead.toolBlock.name, 'vfs_read')
  assert.equal(JSON.parse(projectRead.toolBlock.arguments).path, '/workspace/.skills/vfs-hot-skill.md')

  const layered = await finalText(adapter, [
    user('[skills-journey:vfs-hot-skill] 分层检索技能'),
    tool('{"path":"/workspace/.skills/vfs-hot-skill.md","content":"项目技能","totalLines":1}'),
  ])
  assert.match(layered.text, /SKILLS_LAYERED slug=vfs-hot-skill platformRead=true/)
})

test('proxy adapter forwards session and turn callback binding headers', async () => {
  const credentials = new Map()
  const adapter = new OpenAiCompatibleProxyLlmAdapter({
    proxyBaseUrl: 'https://proxy.invalid',
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers['X-Agent-Session-Id'], 'ags_binding')
      assert.equal(init.headers['X-Agent-Turn-Id'], 'trn_binding')
      credentials.set('seen', true)
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
    turnCredentials: credentials,
  })
  credentials.set('ags_binding', {
    llmProxyUrl: 'https://proxy.invalid',
    tenantId: 'tenant-a',
    userId: 'user-a',
    sessionId: 'ags_binding',
    turnId: 'trn_binding',
  })
  const messages = [{ role: 'user', content: [{ type: 'text', text: '回复 OK' }] }]
  for await (const _chunk of adapter.stream({ sessionId: 'ags_binding', model: 'm', messages })) {
    // Drain the stream; assertions run inside fetch.
  }
  assert.equal(credentials.get('seen'), true)
})

test('proxy adapter parses reasoning_content, reasoning alias, and reasoning-to-tool-calls transitions', async () => {
  const credentials = new Map()
  credentials.set('ags_reason', {
    llmProxyUrl: 'https://proxy.invalid',
    tenantId: 'tenant-a',
    userId: 'user-a',
    sessionId: 'ags_reason',
    turnId: 'trn_reason',
  })

  // Case 1: reasoning_content -> content
  const sseText = [
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '第一步：' } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '核对条件。' } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: '最终结论：' } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: '通过。' } }] })}\n\n`,
    `data: ${JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }, choices: [] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('')

  const adapter1 = new OpenAiCompatibleProxyLlmAdapter({
    proxyBaseUrl: 'https://proxy.invalid',
    fetchImpl: async () => new Response(sseText, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    turnCredentials: credentials,
  })
  const chunks1 = []
  for await (const c of adapter1.stream({
    sessionId: 'ags_reason',
    model: 'reasoning-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
  })) {
    chunks1.push(c)
  }
  const reasoningStart = chunks1.find((c) => c.type === 'block-start' && c.blockType === 'reasoning')
  const reasoningDeltas = chunks1.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('')
  const reasoningEnd = chunks1.find((c) => c.type === 'block-end' && c.block?.type === 'reasoning')
  const textStart = chunks1.find((c) => c.type === 'block-start' && c.blockType === 'text')
  const textDeltas = chunks1.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.ok(reasoningStart)
  assert.equal(reasoningDeltas, '第一步：核对条件。')
  assert.equal(reasoningEnd?.block?.text, '第一步：核对条件。')
  assert.ok(textStart && textStart.index > reasoningStart.index)
  assert.equal(textDeltas, '最终结论：通过。')
  assert.ok(chunks1.indexOf(reasoningEnd) < chunks1.indexOf(textStart))

  // Case 2: reasoning alias -> tool_calls
  const sseTool = [
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning: '需要先查工具' } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_r1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }] } }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('')
  const adapter2 = new OpenAiCompatibleProxyLlmAdapter({
    proxyBaseUrl: 'https://proxy.invalid',
    fetchImpl: async () => new Response(sseTool, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    turnCredentials: credentials,
  })
  const chunks2 = []
  for await (const c of adapter2.stream({
    sessionId: 'ags_reason',
    model: 'reasoning-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
  })) {
    chunks2.push(c)
  }
  const rEnd2 = chunks2.find((c) => c.type === 'block-end' && c.block?.type === 'reasoning')
  const tcStart2 = chunks2.find((c) => c.type === 'block-start' && c.blockType === 'tool-call')
  const tcEnd2 = chunks2.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.equal(rEnd2?.block?.text, '需要先查工具')
  assert.ok(tcStart2 && tcStart2.index > rEnd2.index)
  assert.ok(chunks2.indexOf(rEnd2) < chunks2.indexOf(tcStart2))
  assert.equal(tcEnd2?.block?.id, 'call_r1')
  assert.equal(tcEnd2?.block?.name, 'lookup')
  assert.equal(chunks2.at(-1)?.reason?.kind, 'tool-calls')
})

test('toOpenAiMessages preserves structured tool history and safely downgrades orphans or unclosed calls', () => {
  const structured = toOpenAiMessages([
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'find it' }] },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'hidden internal thought' },
        { type: 'text', text: 'calling tool' },
        { type: 'tool-call', id: 'call_1', name: 'vfs_read', arguments: '{"path":"/a.md"}' },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'call_1',
      source: { kind: 'tool', callId: 'call_1' },
      content: [{ type: 'text', text: 'file body' }],
    },
  ])
  assert.equal(structured.length, 4)
  assert.equal(structured[2].role, 'assistant')
  assert.equal(structured[2].content, 'calling tool')
  assert.equal(structured[2].tool_calls.length, 1)
  assert.deepEqual(structured[2].tool_calls[0], {
    id: 'call_1',
    type: 'function',
    function: { name: 'vfs_read', arguments: '{"path":"/a.md"}' },
  })
  assert.deepEqual(structured[3], {
    role: 'tool',
    tool_call_id: 'call_1',
    name: 'vfs_read',
    content: 'file body',
  })

  // Orphan tool message and unclosed assistant.tool_calls must both downgrade safely
  const degraded = toOpenAiMessages([
    { role: 'tool', toolCallId: 'call_orphan', content: [{ type: 'text', text: 'orphan result' }] },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'call_open_1', name: 't1', arguments: '{}' },
        { type: 'tool-call', id: 'call_open_2', name: 't2', arguments: '{}' },
      ],
    },
    { role: 'tool', toolCallId: 'call_open_1', content: [{ type: 'text', text: 'partial result' }] },
    { role: 'user', content: [{ type: 'text', text: 'next question' }] },
  ])
  assert.equal(degraded.some((m) => m.role === 'tool'), false)
  assert.equal(degraded.some((m) => Array.isArray(m.tool_calls)), false)
  assert.equal(degraded[0].role, 'user')
  assert.match(degraded[0].content, /orphan result/)
  assert.equal(degraded[1].role, 'assistant')
  assert.equal(degraded[2].role, 'user')
  assert.match(degraded[2].content, /partial result/)
})

test('proxy adapter aborts promptly when signal cancels a stalled SSE stream', async () => {
  const credentials = new Map()
  credentials.set('ags_abort', {
    llmProxyUrl: 'https://proxy.invalid',
    tenantId: 'tenant-a',
    userId: 'user-a',
    sessionId: 'ags_abort',
    turnId: 'trn_abort',
  })
  const controller = new AbortController()
  const encoder = new TextEncoder()
  let streamCancelled = false
  const stalledBody = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'first' } }] })}\n\n`))
    },
    cancel() {
      streamCancelled = true
    },
  })

  const adapter = new OpenAiCompatibleProxyLlmAdapter({
    proxyBaseUrl: 'https://proxy.invalid',
    fetchImpl: async (_url, init) => {
      init.signal?.addEventListener('abort', () => {
        stalledBody.cancel().catch(() => {})
      }, { once: true })
      return new Response(stalledBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
    turnCredentials: credentials,
  })

  const seen = []
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream({
      sessionId: 'ags_abort',
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: controller.signal,
    })) {
      seen.push(chunk)
      if (chunk.type === 'text-delta') {
        controller.abort(new DOMException('Cancelled by test', 'AbortError'))
      }
    }
  }, /Abort|Cancelled/)
  assert.ok(seen.some((c) => c.type === 'text-delta' && c.text === 'first'))
  assert.equal(streamCancelled, true)
})

test('summarizeToolResultContent extracts text, truncates at bound, and falls back to error metadata', () => {
  assert.equal(
    summarizeToolResultContent([
      { type: 'image', data: 'base64-secret' },
      { type: 'text', text: 'line1\n   line2\tline3' },
    ]),
    'line1 line2 line3',
  )
  const longText = 'a'.repeat(350)
  const truncated = summarizeToolResultContent([{ type: 'text', text: longText }], undefined, 300)
  assert.equal(truncated.length, 300)
  assert.ok(truncated.endsWith('…'))
  assert.equal(
    summarizeToolResultContent([], { code: 'ERR_DENIED', reason: 'path not allowed' }),
    'path not allowed',
  )
})

test('cloud-demo [mcp:...] hook dispatches generic MCP tools with optional JSON args and composes with [reasoning]', async () => {
  const adapter = new ScriptedDemoLlmAdapter({ mcpToolPrefix: 'scenemill' })
  const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

  // No args
  const noArgs = await firstToolCall(adapter, [user('[mcp:scenemill_character_list] 检查角色')])
  assert.equal(noArgs.toolBlock.name, 'mcp__scenemill__scenemill_character_list')
  assert.deepEqual(JSON.parse(noArgs.toolBlock.arguments), {})

  // With JSON args
  const withArgs = await firstToolCall(adapter, [
    user('[mcp:scenemill_character_list:{"projectId":"proj-9","limit":5}] 检查角色'),
  ])
  assert.equal(withArgs.toolBlock.name, 'mcp__scenemill__scenemill_character_list')
  assert.deepEqual(JSON.parse(withArgs.toolBlock.arguments), { projectId: 'proj-9', limit: 5 })

  // Composed with [reasoning:...] preserves sequential block indices
  const chunks = []
  for await (const chunk of adapter.stream({
    messages: [user('[reasoning:准备调用MCP工具] [mcp:scenemill_character_list:{"projectId":"p1"}]')],
  })) {
    chunks.push(chunk)
  }
  const reasoningStart = chunks.find((c) => c.type === 'block-start' && c.blockType === 'reasoning')
  const toolStart = chunks.find((c) => c.type === 'block-start' && c.blockType === 'tool-call')
  const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.ok(reasoningStart && toolStart)
  assert.equal(reasoningStart.index, 0)
  assert.equal(toolStart.index, 1)
  assert.equal(toolEnd?.block?.name, 'mcp__scenemill__scenemill_character_list')
  assert.deepEqual(JSON.parse(toolEnd.block.arguments), { projectId: 'p1' })
})
