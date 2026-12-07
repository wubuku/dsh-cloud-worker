/**
 * Comprehensive unit & integration tests for UP-1 ~ UP-5:
 * - UP-1: `propose_video_generation` gated by `ENABLE_VIDEO_PROPOSAL_TOOL` / Turn override + handle cache key
 * - UP-2: Default `mcpToolPrefix` = 'cloud', Turn override + cache key, unified MCP headers on tools/list & tools/call (+ 401 retry)
 * - UP-3: `WORKER_INTERNAL_SECRET` startup fail-closed, `ALLOW_INSECURE_NO_SECRET`, dual-secret rolling rotation
 * - UP-4: `turn_ended.usage` aggregation across `cloud-demo` and `cloud-proxy` (including tool calls & SSE usage)
 * - UP-5: `POST /internal/v1/sessions/:id/cancel` `X-Tenant-Id` verification (`403 TENANT_MISMATCH`)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureRuntimeLinks } from '../../scripts/link-runtime.mjs'
import { startCloudWorker } from '../index.mjs'
import { registerScopedMcpTools } from '../plugins/tool-bridge.mjs'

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

function createGateway(options = {}) {
  const sessions = new Map()
  const mcpRequests = []
  const llmRequests = []
  const persistenceHeaders = []
  let tokenSeq = 0
  let proxyCallCount = 0
  let mcpToolCallCount = 0

  const toolsList = options.tools ?? [
    {
      name: 'ledger_query',
      description: 'Query enterprise ledger records',
      inputSchema: { type: 'object', properties: { account: { type: 'string' } } },
      annotations: { readOnlyHint: true },
    },
  ]

  const mockFetch = async (url, init = {}) => {
    const u = new URL(url)
    const body = init.body ? JSON.parse(init.body) : undefined

    if (u.pathname === '/token/refresh' && init.method === 'POST') {
      tokenSeq += 1
      return jsonResponse(200, {
        token: `refreshed-token-${tokenSeq}`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      })
    }

    if (u.pathname === '/internal/agent/llm/v1/chat/completions') {
      proxyCallCount += 1
      llmRequests.push({ headers: { ...init.headers }, body })
      const sseEvents = typeof options.proxySse === 'function'
        ? options.proxySse(proxyCallCount, body)
        : [
            { choices: [{ delta: { content: 'Proxy OK' } }] },
            { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } },
          ]
      const sse = sseEvents.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join('') + 'data: [DONE]\n\n'
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }

    if (u.pathname === '/mcp') {
      mcpRequests.push({ method: body?.method, headers: { ...init.headers }, body })
      if (body.method === 'tools/list') {
        return jsonResponse(200, { jsonrpc: '2.0', id: body.id, result: { tools: toolsList } })
      }
      if (body.method === 'tools/call') {
        mcpToolCallCount += 1
        if (options.failFirstMcpCallWith401 && mcpToolCallCount === 1) {
          return jsonResponse(401, { error: 'token expired' })
        }
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: { ok: true, tool: body.params?.name, args: body.params?.arguments },
        })
      }
    }

    if (u.pathname === '/internal/v1/persistence/sessions' && init.method === 'POST') {
      persistenceHeaders.push({ ...init.headers })
      const rec = {
        tenantId: init.headers['X-Tenant-Id'],
        projectId: body.projectId,
        ownerUserId: body.ownerUserId,
        preset: body.preset,
        header: body.header,
        events: [],
        generation: 1,
        revision: 0,
      }
      sessions.set(body.sessionId, rec)
      return jsonResponse(200, { generation: 1, lastSeq: -1 })
    }

    const sm = u.pathname.match(/^\/internal\/v1\/persistence\/sessions\/([^/]+)(\/.*)?$/)
    if (sm) {
      persistenceHeaders.push({ ...init.headers })
      const id = decodeURIComponent(sm[1])
      const sub = sm[2] || ''
      const rec = sessions.get(id)
      if (!rec || rec.tenantId !== init.headers['X-Tenant-Id']) return jsonResponse(404, { error: 'not found' })
      if (sub === '' && init.method === 'GET') {
        return jsonResponse(200, { header: rec.header, lastSeq: rec.events.length - 1, revision: rec.revision })
      }
      if (sub === '/open' && init.method === 'POST') {
        if (body.access === 'write') rec.generation += 1
        return jsonResponse(200, {
          header: rec.header,
          lastSeq: rec.events.length - 1,
          generation: rec.generation,
          projectId: rec.projectId,
          ownerUserId: rec.ownerUserId,
          preset: rec.preset,
        })
      }
      if (sub === '/events' && init.method === 'GET') {
        return jsonResponse(200, { events: rec.events })
      }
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

    if (u.pathname === '/internal/v1/persistence/proposals' && init.method === 'POST') {
      return jsonResponse(200, { proposalId: 'prop_up1_01', estimatedCredits: 35, status: 'PENDING' })
    }

    return jsonResponse(404, { error: `unhandled: ${init.method} ${u.pathname}` })
  }

  return { mockFetch, mcpRequests, llmRequests, persistenceHeaders, sessions }
}

test('UP-1: propose_video_generation is omitted by default and registered only when explicitly enabled (with handle cache isolation)', async () => {
  const registeredDefault = []
  const fakeCtxDefault = { tools: { register: (t) => { registeredDefault.push(t.name); return () => {} } } }
  const gw = createGateway()
  await registerScopedMcpTools(fakeCtxDefault, {
    turnAuthRef: { current: { mcpEndpoint: 'http://mock.local/mcp', mcpToken: 'tok' } },
    turnScopeRef: { current: { tenantId: 't1', sessionId: 's1', turnId: 'trn1', requestId: 'req1' } },
    fetchImpl: gw.mockFetch,
  })
  assert.deepEqual(registeredDefault, ['mcp__cloud__ledger_query'])
  assert.equal(registeredDefault.includes('propose_video_generation'), false)

  // Integration: same session toggles enableVideoProposalTool false -> true
  const auth = 'secret-up1'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 10_000,
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    fetchImpl: gw.mockFetch,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    // Turn 1: default false -> video proposal tool is NOT registered
    const res1 = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 't1',
        userId: 'u1',
        sessionId: 'sess-up1',
        turnId: 'trn-1',
        prompt: { text: '[force-tool] 帮我生成视频，镜头 p1' },
        delegatedAuth: { mcpEndpoint: 'http://mock.local/mcp', mcpToken: 'tok', allowedDomains: ['ledger'] },
      }),
    })
    const frames1 = await readNdjson(res1)
    assert.equal(frames1.some((f) => f.type === 'approval_required'), false)
    assert.ok(frames1.some((f) => f.type === 'tool_result' && f.isError === true))

    // Turn 2: same session explicitly enables enableVideoProposalTool -> handle rebuilt, proposal works
    const res2 = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 't1',
        userId: 'u1',
        sessionId: 'sess-up1',
        turnId: 'trn-2',
        enableVideoProposalTool: true,
        prompt: { text: '[force-tool] 帮我生成视频，镜头 p1' },
        delegatedAuth: { mcpEndpoint: 'http://mock.local/mcp', mcpToken: 'tok', allowedDomains: ['ledger'] },
      }),
    })
    const frames2 = await readNdjson(res2)
    const approval = frames2.find((f) => f.type === 'approval_required')
    assert.ok(approval, JSON.stringify(frames2))
    assert.equal(approval.proposal.proposalId, 'prop_up1_01')
    assert.equal(approval.proposal.status, 'AWAITING_HUMAN_CONFIRMATION')
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('UP-2: default prefix is cloud, Turn overrides prefix with handle rebuild, and tools/list + tools/call (+ 401 retry) forward all standard headers', async () => {
  const gw = createGateway({
    failFirstMcpCallWith401: true,
    proxySse: (callNum, body) => {
      const toolNames = (body.tools ?? []).map((t) => t.function.name)
      if (callNum === 1 || callNum === 3) {
        const targetTool = toolNames.find((n) => n.endsWith('__ledger_query'))
        return [
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: `call_proxy_${callNum}`,
                  type: 'function',
                  function: { name: targetTool, arguments: '{"account":"A-01"}' },
                }],
              },
            }],
          },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } },
        ]
      }
      return [
        { choices: [{ delta: { content: 'Ledger checked.' } }] },
        { choices: [], usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 } },
      ]
    },
  })

  const auth = 'secret-up2'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 10_000,
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock.local/internal/agent/llm',
    fetchImpl: gw.mockFetch,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    // Turn 1: Turn-level override mcpToolPrefix='esa' + 401 refresh retry on tools/call
    const res1 = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Worker-Secret': auth,
        'X-Request-Id': 'req-up2-1',
      },
      body: JSON.stringify({
        tenantId: 'tenant-esa',
        userId: 'user-esa',
        sessionId: 'sess-up2',
        turnId: 'trn-up2-1',
        provider: 'cloud-proxy',
        model: 'gpt-test',
        prompt: { text: 'Query ledger' },
        delegatedAuth: {
          mcpEndpoint: 'http://mock.local/mcp',
          mcpToken: 'tok-initial',
          llmToken: 'tok-initial',
          mcpToolPrefix: 'esa',
          allowedDomains: ['ledger', 'audit'],
          tokenRefreshUrl: 'http://mock.local/token/refresh',
          tokenExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        },
      }),
    })
    const frames1 = await readNdjson(res1)
    assert.ok(frames1.some((f) => f.type === 'tool_call' && f.name === 'mcp__esa__ledger_query'), JSON.stringify(frames1))
    const end1 = frames1.find((f) => f.type === 'turn_ended')
    assert.ok(end1, JSON.stringify(frames1))
    // UP-4 assertion on cloud-proxy with tool call!
    assert.deepEqual(end1.usage, {
      inputTokens: 250,
      outputTokens: 45,
      totalTokens: 295,
      steps: 2,
      toolCalls: 1,
    })

    // Verify headers on tools/list, first tools/call (401), and retried tools/call (200)
    assert.equal(gw.mcpRequests.length, 3, JSON.stringify(gw.mcpRequests))
    for (const [idx, req] of gw.mcpRequests.entries()) {
      assert.equal(req.headers['X-Tenant-Id'], 'tenant-esa', `req ${idx} X-Tenant-Id`)
      assert.equal(req.headers['X-Agent-Session-Id'], 'sess-up2', `req ${idx} X-Agent-Session-Id`)
      assert.equal(req.headers['X-Agent-Turn-Id'], 'trn-up2-1', `req ${idx} X-Agent-Turn-Id`)
      assert.equal(req.headers['X-Request-Id'], 'req-up2-1', `req ${idx} X-Request-Id`)
      assert.equal(req.headers['X-Allowed-Domains'], 'ledger,audit', `req ${idx} X-Allowed-Domains`)
      assert.equal('X-SceneMill-Allowed-Domains' in req.headers, false, `req ${idx} must not leak legacy header`)
    }
    assert.equal(gw.mcpRequests[0].method, 'tools/list')
    assert.equal(gw.mcpRequests[1].method, 'tools/call')
    assert.equal(gw.mcpRequests[1].headers.Authorization, 'Bearer tok-initial')
    assert.equal(gw.mcpRequests[2].method, 'tools/call')
    assert.equal(gw.mcpRequests[2].headers.Authorization, 'Bearer refreshed-token-1')

    // Turn 2: same session switches mcpToolPrefix -> 'scenemill' -> handle rebuilt, legacy header emitted
    const res2 = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Worker-Secret': auth,
        'X-Request-Id': 'req-up2-2',
      },
      body: JSON.stringify({
        tenantId: 'tenant-esa',
        userId: 'user-esa',
        sessionId: 'sess-up2',
        turnId: 'trn-up2-2',
        provider: 'cloud-proxy',
        model: 'gpt-test',
        prompt: { text: 'Query again with scenemill prefix' },
        delegatedAuth: {
          mcpEndpoint: 'http://mock.local/mcp',
          mcpToken: 'tok-sm',
          llmToken: 'tok-sm',
          mcpToolPrefix: 'scenemill',
          allowedDomains: ['episode'],
        },
      }),
    })
    const frames2 = await readNdjson(res2)
    assert.ok(frames2.some((f) => f.type === 'tool_call' && f.name === 'mcp__scenemill__ledger_query'), JSON.stringify(frames2))
    const smCalls = gw.mcpRequests.slice(3)
    assert.equal(smCalls.length, 2)
    assert.equal(smCalls[0].headers['X-Allowed-Domains'], 'episode')
    assert.equal(smCalls[0].headers['X-SceneMill-Allowed-Domains'], 'episode')
    assert.equal(smCalls[1].headers['X-Allowed-Domains'], 'episode')
    assert.equal(smCalls[1].headers['X-SceneMill-Allowed-Domains'], 'episode')
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('UP-3: missing WORKER_INTERNAL_SECRET fails closed at startup; dual-secret rotation accepts primary & secondary while rejecting invalid', async () => {
  const gw = createGateway()
  await assert.rejects(
    () => startCloudWorker({
      port: 0,
      host: 'localhost',
      internalSecret: '',
      persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
      fetchImpl: gw.mockFetch,
    }),
    /WORKER_INTERNAL_SECRET is required/,
  )

  // Explicit ALLOW_INSECURE_NO_SECRET=true works for local dev
  {
    const { ctx, worker, address } = await startCloudWorker({
      port: 0,
      host: 'localhost',
      internalSecret: '',
      allowInsecureNoSecret: true,
      persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
      fetchImpl: gw.mockFetch,
    })
    try {
      const res = await fetch(`http://localhost:${address.port}/internal/v1/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId: 't1', sessionId: 'sess-insecure', prompt: { text: 'hi' } }),
      })
      assert.equal(res.status, 200)
      await readNdjson(res)
    } finally {
      await worker.drainAndClose()
      await ctx.fiber.dispose()
    }
  }

  // Dual-secret rolling rotation
  const gwRot = createGateway()
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: 'primary-secret-v2',
    internalSecondarySecret: 'secondary-secret-v1',
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    fetchImpl: gwRot.mockFetch,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    // /health and /metrics remain unauthenticated
    assert.equal((await fetch(`${baseUrl}/internal/v1/health`)).status, 200)
    assert.equal((await fetch(`${baseUrl}/internal/v1/metrics`)).status, 200)

    // Missing or wrong secret -> 401
    assert.equal((await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenantId: 't1', prompt: { text: 'no secret' } }),
    })).status, 401)
    assert.equal((await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': 'wrong' },
      body: JSON.stringify({ tenantId: 't1', prompt: { text: 'wrong secret' } }),
    })).status, 401)

    // Primary secret -> 200
    const resPrimary = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': 'primary-secret-v2' },
      body: JSON.stringify({ tenantId: 't1', sessionId: 'sess-rot-1', prompt: { text: 'via primary' } }),
    })
    assert.equal(resPrimary.status, 200)
    await readNdjson(resPrimary)

    // Secondary secret -> 200, outbound callbacks still use primary
    const resSecondary = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': 'secondary-secret-v1' },
      body: JSON.stringify({ tenantId: 't1', sessionId: 'sess-rot-2', prompt: { text: 'via secondary' } }),
    })
    assert.equal(resSecondary.status, 200)
    await readNdjson(resSecondary)
    assert.ok(gwRot.persistenceHeaders.length > 0)
    assert.ok(gwRot.persistenceHeaders.every((h) => h['X-Internal-Worker-Secret'] === 'primary-secret-v2'))
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('UP-4: cloud-demo turn_ended frame includes accurate aggregated usage', async () => {
  const gw = createGateway({
    tools: [{ name: 'scenemill_character_list', description: 'List chars', inputSchema: { type: 'object', properties: {} } }],
  })
  const auth = 'secret-up4'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    fetchImpl: gw.mockFetch,
  })
  try {
    const res = await fetch(`http://localhost:${address.port}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 't1',
        userId: 'u1',
        sessionId: 'sess-up4',
        prompt: { text: '[force-tool] 检查角色' },
        delegatedAuth: { mcpEndpoint: 'http://mock.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    const frames = await readNdjson(res)
    const toolCalls = frames.filter((f) => f.type === 'tool_call')
    const ended = frames.find((f) => f.type === 'turn_ended')
    assert.ok(ended?.usage, JSON.stringify(ended))
    assert.equal(ended.usage.toolCalls, toolCalls.length)
    assert.equal(ended.usage.toolCalls, 1)
    assert.equal(ended.usage.steps, 2)
    assert.equal(ended.usage.inputTokens, 1100)
    assert.equal(ended.usage.outputTokens, 184)
    assert.equal(ended.usage.totalTokens, 1284)
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('UP-5: cancel rejects cross-tenant X-Tenant-Id with 403 without aborting session, and allows owner tenant', async () => {
  const gw = createGateway()
  const auth = 'secret-up5'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 10_000,
    persistenceBaseUrl: 'http://mock.local/internal/v1/persistence',
    fetchImpl: gw.mockFetch,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    // 1. Cross-tenant cancel -> 403, Tenant A turn completes normally
    const turnA = fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-A',
        userId: 'u1',
        sessionId: 'sess-up5-a',
        prompt: { text: '[delay:250] 租户A正常任务' },
      }),
    })
    await sleep(50)
    const crossCancel = await fetch(`${baseUrl}/internal/v1/sessions/sess-up5-a/cancel`, {
      method: 'POST',
      headers: {
        'X-Internal-Worker-Secret': auth,
        'X-Tenant-Id': 'tenant-B',
      },
    })
    assert.equal(crossCancel.status, 403)
    const crossBody = await crossCancel.json()
    assert.equal(crossBody.cancelled, false)
    assert.equal(crossBody.code, 'TENANT_MISMATCH')

    const framesA = await readNdjson(await turnA)
    assert.ok(framesA.some((f) => f.type === 'turn_ended' && f.reason === 'completed'), JSON.stringify(framesA))

    // 2. Same-tenant cancel -> 200
    const turnA2 = fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-A',
        userId: 'u1',
        sessionId: 'sess-up5-a2',
        prompt: { text: '[delay:2000] 租户A可取消任务' },
      }),
    })
    await sleep(50)
    const ownerCancel = await fetch(`${baseUrl}/internal/v1/sessions/sess-up5-a2/cancel`, {
      method: 'POST',
      headers: {
        'X-Internal-Worker-Secret': auth,
        'X-Tenant-Id': 'tenant-A',
      },
    })
    assert.equal(ownerCancel.status, 200)
    const ownerBody = await ownerCancel.json()
    assert.equal(ownerBody.cancelled, true)
    await readNdjson(await turnA2)
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})
