/**
 * Comprehensive unit & integration tests for W1–W5 batch concurrency & protocol hardening:
 * - W1: ephemeral sessions (zero persistence HTTP, immediate eviction), maxConcurrentTurns / maxActiveHandles 503 backpressure
 * - W2: disableMcp, strict_read_only VFS (5 tools only), vfsConfig.allowedRoots (/fork, /skills), reminderMode
 * - W3: llmOptions passthrough (systemPrompt, temperature, topP, maxTokens, reasoningEffort, thinkingControl, responseFormat) + input validation
 * - W4: maxToolResultChars truncation, maxTotalToolResultChars + finalConvergenceOnBudgetExhausted (tool-free final step with response_format)
 * - W5: #ensureHandle cache-key invalidation (permissionMode / vfsBaseUrl / disableMcp) + Prometheus metrics
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureRuntimeLinks } from '../../scripts/link-runtime.mjs'
import { startCloudWorker } from '../index.mjs'
import { readOnlyVfsOps, resolveReadableRoots, formatWorkspaceReminder } from '../plugins/workspace-vfs.mjs'
import { truncateToolText } from '../plugins/budget-guard.mjs'

ensureRuntimeLinks()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function readNdjson(response) {
  const text = await response.text()
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function createHardeningGateway(options = {}) {
  const sessions = new Map()
  const persistenceRequests = []
  const mcpRequests = []
  const llmRequests = []
  const vfsRequests = []
  let proxyCallCount = 0

  const mockFetch = async (url, init = {}) => {
    const u = new URL(url)
    const body = init.body ? JSON.parse(init.body) : undefined

    if (u.pathname === '/internal/agent/llm/v1/chat/completions') {
      proxyCallCount += 1
      llmRequests.push({ headers: { ...init.headers }, body })
      if (options.llmDelayMs) {
        await sleep(options.llmDelayMs)
      }
      const sseEvents = typeof options.proxySse === 'function'
        ? options.proxySse(proxyCallCount, body)
        : [
            { choices: [{ delta: { content: '{"ok":true}' } }] },
            { choices: [], usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } },
          ]
      const sse = sseEvents.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join('') + 'data: [DONE]\n\n'
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }

    if (u.pathname === '/mcp') {
      mcpRequests.push({ method: body?.method, headers: { ...init.headers }, body })
      if (body.method === 'tools/list') {
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{
              name: 'sample_query',
              description: 'Sample MCP tool',
              inputSchema: { type: 'object', properties: {} },
            }],
          },
        })
      }
      return jsonResponse(200, { jsonrpc: '2.0', id: body.id, result: { ok: true } })
    }

    const vfsMatch = u.pathname.match(/\/vfs\/(ls|stat|read|glob|grep|write|edit|mkdir|mv|delete|savepoint|undo-preview|undo-apply)$/)
    if (vfsMatch) {
      const op = vfsMatch[1]
      vfsRequests.push({ op, path: u.pathname, body })
      if (op === 'read') {
        const content = typeof options.vfsReadContent === 'function'
          ? options.vfsReadContent(body.path)
          : `content of ${body.path}`
        return jsonResponse(200, {
          path: body.path,
          content,
          startLine: 1,
          endLine: 1,
          totalLines: 1,
          truncated: false,
        })
      }
      if (op === 'ls') {
        return jsonResponse(200, { path: body.path, entries: [{ name: 'doc.md', type: 'file' }] })
      }
      return jsonResponse(200, { ok: true })
    }

    if (u.pathname.startsWith('/internal/v1/persistence/')) {
      persistenceRequests.push({ method: init.method, path: u.pathname, body })
      if (u.pathname === '/internal/v1/persistence/sessions' && init.method === 'POST') {
        sessions.set(body.sessionId, {
          tenantId: init.headers['X-Tenant-Id'],
          header: body.header,
          events: [],
          generation: 1,
          revision: 0,
        })
        return jsonResponse(200, { generation: 1, lastSeq: -1 })
      }
      const sm = u.pathname.match(/^\/internal\/v1\/persistence\/sessions\/([^/]+)(\/.*)?$/)
      if (sm) {
        const id = decodeURIComponent(sm[1])
        const sub = sm[2] || ''
        const rec = sessions.get(id)
        if (!rec) return jsonResponse(404, { error: 'not found' })
        if (sub === '' && init.method === 'GET') {
          return jsonResponse(200, { header: rec.header, lastSeq: rec.events.length - 1, revision: rec.revision })
        }
        if (sub === '/open' && init.method === 'POST') {
          return jsonResponse(200, { header: rec.header, lastSeq: rec.events.length - 1, generation: rec.generation })
        }
        if (sub === '/events' && init.method === 'GET') return jsonResponse(200, { events: rec.events })
        if (sub === '/events' && init.method === 'POST') {
          rec.events.push(...body.events)
          rec.revision += 1
          return jsonResponse(200, { lastSeq: rec.events.length - 1, revision: rec.revision })
        }
        if (sub === '/renew' && init.method === 'POST') {
          return jsonResponse(200, { renewed: true, generation: rec.generation, cancelRequested: false })
        }
        if (sub === '/flush' && init.method === 'POST') return jsonResponse(200, { ok: true })
        if (sub === '/release' && init.method === 'POST') return jsonResponse(200, { released: true })
      }
    }

    return jsonResponse(404, { error: `unhandled: ${init.method} ${u.pathname}` })
  }

  return { mockFetch, persistenceRequests, mcpRequests, llmRequests, vfsRequests }
}

test('W2 unit: strict_read_only VFS ops, allowedRoots allowlist, and reminderMode', () => {
  assert.deepEqual(
    readOnlyVfsOps('READ_ONLY'),
    ['ls', 'stat', 'read', 'glob', 'grep', 'savepoint', 'undo-preview'],
  )
  assert.deepEqual(
    readOnlyVfsOps('strict_read_only'),
    ['ls', 'stat', 'read', 'glob', 'grep'],
  )
  assert.deepEqual(
    readOnlyVfsOps('READ_ONLY', { strictReadOnly: true }),
    ['ls', 'stat', 'read', 'glob', 'grep'],
  )

  assert.deepEqual(
    resolveReadableRoots(['/workspace', '/fork', '/skills', '/etc']),
    ['/workspace', '/fork', '/skills'],
  )

  const readonlyReminder = formatWorkspaceReminder(true, '', {
    reminderMode: 'readonly_reasoning',
    readableRoots: ['/workspace', '/fork'],
  })
  assert.ok(readonlyReminder.includes('/workspace'))
  assert.ok(readonlyReminder.includes('/fork'))
  assert.equal(readonlyReminder.includes('/session/plan.md'), false)

  assert.equal(formatWorkspaceReminder(true, 'ignored', { reminderMode: 'none' }), '')
})

test('W4 unit: truncateToolText enforces maxChars cleanly', () => {
  assert.equal(truncateToolText('hello', 10), 'hello')
  const out = truncateToolText('a'.repeat(500), 100)
  assert.ok(out.length <= 100)
  assert.ok(out.includes('truncated'))
})

test('W1: ephemeral session makes zero persistence HTTP calls, evicts immediately, and tracks metric', async () => {
  const gw = createHardeningGateway()
  const auth = 'secret-w1-ephemeral'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 60_000,
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock.local/internal/agent/llm',
    fetchImpl: gw.mockFetch,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    const res = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 't1',
        userId: 'u1',
        sessionId: 'sess-ephemeral-1',
        provider: 'cloud-proxy',
        model: 'test-model',
        ephemeral: true,
        disableMcp: true,
        prompt: { text: 'Quick ephemeral turn' },
      }),
    })
    assert.equal(res.status, 200)
    const frames = await readNdjson(res)
    assert.ok(frames.some((f) => f.type === 'turn_ended' && f.reason === 'completed'), JSON.stringify(frames))

    assert.equal(gw.persistenceRequests.length, 0, 'ephemeral session must make zero persistence HTTP calls')
    assert.equal(gw.mcpRequests.length, 0, 'disableMcp must skip MCP tools/list')

    const health = await (await fetch(`${baseUrl}/internal/v1/health`)).json()
    assert.equal(health.activeHandles, 0, 'ephemeral session must be evicted immediately on finish')
    assert.equal(health.activeTurns, 0)

    const metrics = await (await fetch(`${baseUrl}/internal/v1/metrics`)).text()
    assert.match(metrics, /dsh_cloud_worker_ephemeral_evictions_total 1/)
    assert.match(metrics, /dsh_cloud_worker_llm_proxy_inflight 0/)
    assert.match(metrics, /dsh_cloud_worker_event_loop_lag_p50_ms /)
    assert.match(metrics, /dsh_cloud_worker_event_loop_lag_p99_ms /)
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('W1: maxConcurrentTurns returns 503 WORKER_OVERLOADED with Retry-After and increments counter', async () => {
  const gw = createHardeningGateway({ llmDelayMs: 250 })
  const auth = 'secret-w1-limit'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    maxConcurrentTurns: 2,
    maxActiveHandles: 4,
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock.local/internal/agent/llm',
    fetchImpl: gw.mockFetch,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    const startTurn = (sid) => fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 't1',
        sessionId: sid,
        provider: 'cloud-proxy',
        model: 'test-model',
        ephemeral: true,
        disableMcp: true,
        prompt: { text: `turn ${sid}` },
      }),
    })

    const p1 = startTurn('sess-conc-1')
    const p2 = startTurn('sess-conc-2')
    await sleep(40)
    const res3 = await startTurn('sess-conc-3')
    assert.equal(res3.status, 503)
    assert.equal(res3.headers.get('retry-after'), '1')
    const errBody = await res3.json()
    assert.equal(errBody.code, 'WORKER_OVERLOADED')

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    await Promise.all([readNdjson(r1), readNdjson(r2)])

    const metrics = await (await fetch(`${baseUrl}/internal/v1/metrics`)).text()
    assert.match(metrics, /dsh_cloud_worker_rejected_overload_total 1/)
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('W2 + W3 + W4: strict_read_only VFS, custom roots (/fork), llmOptions, truncation & final tool-free convergence', async () => {
  const gw = createHardeningGateway({
    vfsReadContent: (p) => `FILE(${p}): ` + 'X'.repeat(500),
    proxySse: (callNum) => {
      if (callNum === 1) {
        return [
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_vfs_1',
                  type: 'function',
                  function: { name: 'vfs_read', arguments: JSON.stringify({ path: '/fork/chapter-01.md' }) },
                }],
              },
            }],
          },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
        ]
      }
      return [
        { choices: [{ delta: { content: '{"summary":"converged"}' } }] },
        { choices: [], usage: { prompt_tokens: 140, completion_tokens: 15, total_tokens: 155 } },
      ]
    },
  })

  const auth = 'secret-w234'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock.local/internal/agent/llm',
    fetchImpl: gw.mockFetch,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    // Validation checks
    const badLlmOpts = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({ tenantId: 't1', llmOptions: 'invalid', prompt: { text: 'hi' } }),
    })
    assert.equal(badLlmOpts.status, 400)
    assert.equal((await badLlmOpts.json()).code, 'INVALID_LLM_OPTIONS')

    const badVfsCfg = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({ tenantId: 't1', vfsConfig: ['not-object'], prompt: { text: 'hi' } }),
    })
    assert.equal(badVfsCfg.status, 400)
    assert.equal((await badVfsCfg.json()).code, 'INVALID_VFS_CONFIG')

    const res = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 't1',
        userId: 'u1',
        sessionId: 'sess-w234',
        provider: 'cloud-proxy',
        model: 'reasoning-v1',
        ephemeral: true,
        disableMcp: true,
        disableSkills: true,
        permissionMode: 'strict_read_only',
        vfsConfig: {
          strictReadOnly: true,
          readableRoots: ['/workspace', '/fork'],
          reminderMode: 'readonly_reasoning',
        },
        llmOptions: {
          systemPrompt: 'Custom batch system instruction.',
          replaceSystemPrompt: true,
          temperature: 0.2,
          topP: 0.9,
          maxTokens: 4096,
          reasoningEffort: 'medium',
          thinkingControl: { type: 'enabled' },
          responseFormat: { type: 'json_object' },
        },
        budget: {
          maxSteps: 2,
          maxToolResultChars: 120,
          maxTotalToolResultChars: 100,
          finalConvergenceOnBudgetExhausted: true,
        },
        delegatedAuth: {
          vfsBaseUrl: 'http://mock.local/vfs',
        },
        prompt: { text: 'Analyze /fork/chapter-01.md and return JSON.' },
      }),
    })
    assert.equal(res.status, 200)
    const frames = await readNdjson(res)
    assert.ok(frames.some((f) => f.type === 'turn_ended' && f.reason === 'completed'), JSON.stringify(frames))

    assert.equal(gw.llmRequests.length, 2, 'should execute 1 tool step + 1 final convergence step')

    // Step 1 assertions: strict 5 VFS tools only, custom system prompt replaces default cleanly, no response_format during tool step
    const step1 = gw.llmRequests[0].body
    const step1Tools = (step1.tools ?? []).map((t) => t.function.name).sort()
    assert.deepEqual(step1Tools, ['vfs_glob', 'vfs_grep', 'vfs_ls', 'vfs_read', 'vfs_stat'])
    assert.equal(step1.messages[0].role, 'system')
    assert.equal(step1.messages[0].content, 'Custom batch system instruction.')
    assert.equal(step1.temperature, 0.2)
    assert.equal(step1.top_p, 0.9)
    assert.equal(step1.max_tokens, 4096)
    assert.equal(step1.reasoning_effort, 'medium')
    assert.deepEqual(step1.thinking_control, { type: 'enabled' })
    assert.equal('response_format' in step1, false, 'response_format should not be attached on tool step by default')

    // VFS call hit /fork/chapter-01.md and output was truncated to <= 120 chars
    assert.equal(gw.vfsRequests.length, 1)
    assert.equal(gw.vfsRequests[0].body.path, '/fork/chapter-01.md')

    // Step 2 assertions (final convergence): tools stripped, tool history flattened, response_format attached, reminder injected
    const step2 = gw.llmRequests[1].body
    assert.equal('tools' in step2, false, 'final convergence step must strip tools')
    assert.deepEqual(step2.response_format, { type: 'json_object' })
    assert.equal(
      step2.messages.some((m) => m.role === 'tool'),
      false,
      'final convergence step must not carry raw role=tool messages without tools',
    )
    assert.equal(
      step2.messages.some((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0),
      false,
      'final convergence step must not carry assistant.tool_calls without tools',
    )
    const notesMsg = step2.messages.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('<VFS_LOOKUP_NOTES>'),
    )
    assert.ok(
      notesMsg && notesMsg.content.includes('[vfs_read]') && notesMsg.content.includes('truncated'),
      JSON.stringify(step2.messages),
    )
    const lastUser = [...step2.messages].reverse().find((m) => m.role === 'user')
    assert.ok(lastUser && lastUser.content.includes('<FINAL_ANSWER_REMINDER>'), JSON.stringify(lastUser))

    const metrics = await (await fetch(`${baseUrl}/internal/v1/metrics`)).text()
    assert.match(metrics, /dsh_cloud_worker_vfs_calls_total 1/)
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('W5: #ensureHandle invalidates cache when permissionMode or disableMcp changes on same sessionId', async () => {
  const gw = createHardeningGateway()
  const auth = 'secret-w5-cache'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 60_000,
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock.local/internal/agent/llm',
    fetchImpl: gw.mockFetch,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    // Turn 1: READ_ONLY (7 VFS tools) + MCP enabled
    const res1 = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 't1',
        sessionId: 'sess-w5-reuse',
        provider: 'cloud-proxy',
        model: 'test-model',
        permissionMode: 'READ_ONLY',
        delegatedAuth: {
          mcpEndpoint: 'http://mock.local/mcp',
          mcpToken: 'tok',
          vfsBaseUrl: 'http://mock.local/vfs',
        },
        prompt: { text: 'turn 1' },
      }),
    })
    await readNdjson(res1)
    const tools1 = (gw.llmRequests[0].body.tools ?? []).map((t) => t.function.name)
    assert.ok(tools1.includes('vfs_savepoint'))
    assert.ok(tools1.includes('mcp__cloud__sample_query'))

    // Turn 2: same sessionId switches to strict_read_only + disableMcp: true -> handle must rebuild
    const res2 = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 't1',
        sessionId: 'sess-w5-reuse',
        provider: 'cloud-proxy',
        model: 'test-model',
        permissionMode: 'strict_read_only',
        disableMcp: true,
        disableSkills: true,
        delegatedAuth: {
          vfsBaseUrl: 'http://mock.local/vfs',
        },
        prompt: { text: 'turn 2' },
      }),
    })
    await readNdjson(res2)
    const tools2 = (gw.llmRequests[1].body.tools ?? []).map((t) => t.function.name).sort()
    assert.deepEqual(tools2, ['vfs_glob', 'vfs_grep', 'vfs_ls', 'vfs_read', 'vfs_stat'])
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})
