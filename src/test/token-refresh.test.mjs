/**
 * Rolling delegated-token refresh hardening tests for CloudHttpWorker.
 *
 * Reuses the exact in-memory control-plane gateway + startCloudWorker startup
 * from worker-smoke.test.mjs, with a /token/refresh route and short, injected
 * refresh windows so every case is deterministic and < 2s (no 60s sleeps).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureRuntimeLinks } from '../../scripts/link-runtime.mjs'
import { startCloudWorker } from '../index.mjs'

ensureRuntimeLinks()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await sleep(5)
  }
}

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

function postTurn(baseUrl, auth, body) {
  return fetch(`${baseUrl}/internal/v1/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
    body: JSON.stringify(body),
  })
}

function turnBody(sessionId, promptText, delegatedAuth, extra = {}) {
  return {
    tenantId: 'tenant-1',
    userId: 'user-1',
    projectId: 'proj-demo-001',
    sessionId,
    turnId: `trn-${sessionId}`,
    prompt: { text: promptText },
    delegatedAuth: {
      mcpEndpoint: 'http://mock-cp.local/mcp',
      mcpToken: 'initial-token',
      allowedDomains: ['character'],
      ...delegatedAuth,
    },
    ...extra,
  }
}

function createInMemoryControlPlaneGateway(options = {}) {
  const leaseTtlMs = options.leaseTtlMs ?? 30_000
  const sessions = new Map()
  const mcpAuthTokensSeen = []
  const mcpToolCallsSeen = []
  const llmProxyHeadersSeen = []
  const tokenRefreshCalls = []
  let tokenSeq = 0
  let renewCalls = 0

  const mockFetch = async (url, init = {}) => {
    const u = new URL(url)
    const body = init.body ? JSON.parse(init.body) : undefined

    // Delegated token refresh endpoint (timer + 401 on-demand paths).
    if (u.pathname === '/token/refresh' && init.method === 'POST') {
      tokenRefreshCalls.push({ ...init.headers })
      const rawStatus = options.tokenRefreshStatus ?? 200
      const status = typeof rawStatus === 'function'
        ? rawStatus(tokenRefreshCalls.length)
        : rawStatus
      if (status !== 200) return jsonResponse(status, { error: 'delegated token refresh rejected' })
      if (options.tokenRefreshDelayMs) await sleep(options.tokenRefreshDelayMs)
      tokenSeq += 1
      return jsonResponse(200, {
        token: `rotated-token-${tokenSeq}`,
        expiresAt: new Date(Date.now() + (options.refreshTtlMs ?? 250)).toISOString(),
      })
    }

    // Mock Internal LLM Proxy (/internal/agent/llm/v1/chat/completions).
    if (u.pathname === '/internal/agent/llm/v1/chat/completions') {
      llmProxyHeadersSeen.push({ ...init.headers })
      const auth = init.headers?.Authorization || ''
      const rawStatus = options.llmProxyStatus ?? 200
      const proxyStatus = typeof rawStatus === 'function'
        ? rawStatus(llmProxyHeadersSeen.length)
        : rawStatus
      if (proxyStatus !== 200) return jsonResponse(proxyStatus, { error: 'delegated token expired' })
      if (!auth.startsWith('Bearer ')) return jsonResponse(401, { error: 'missing delegated token' })
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: '代理流式响应' } }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }

    // Mock Stateless /mcp endpoint.
    if (u.pathname === '/mcp') {
      if (init.headers?.Authorization) mcpAuthTokensSeen.push(init.headers.Authorization)
      if (body.method === 'tools/list') {
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{
              name: 'scenemill_character_list',
              description: 'List characters and reference image coverage for a project',
              inputSchema: {
                type: 'object',
                properties: { projectId: { type: 'string' } },
              },
              annotations: { readOnlyHint: true },
            }],
          },
        })
      }
      if (body.method === 'tools/call') {
        mcpToolCallsSeen.push({ name: body.params?.name, arguments: body.params?.arguments })
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            projectId: body.params?.arguments?.projectId ?? 'proj-demo-001',
            characters: [{ id: 'char-01', name: '林小婉', hasReferenceImage: true }],
          },
        })
      }
      return jsonResponse(400, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown method' } })
    }

    // Mock Control-Plane Session Persistence Gateway.
    if (u.pathname === '/internal/v1/persistence/sessions' && init.method === 'POST') {
      if (sessions.has(body.sessionId)) return jsonResponse(409, { error: 'already exists' })
      const rec = {
        tenantId: init.headers['X-Tenant-Id'],
        projectId: body.projectId,
        ownerUserId: body.ownerUserId,
        preset: body.preset,
        header: body.header,
        events: [],
        generation: 1,
        revision: 0,
        ownerWorkerId: body.workerId,
        leaseExpiresAt: Date.now() + leaseTtlMs,
      }
      sessions.set(body.sessionId, rec)
      return jsonResponse(200, { generation: rec.generation, lastSeq: -1 })
    }

    const sessionMatch = u.pathname.match(/^\/internal\/v1\/persistence\/sessions\/([^/]+)(\/.*)?$/)
    if (sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1])
      const sub = sessionMatch[2] || ''
      const rec = sessions.get(id)

      if (sub === '' && init.method === 'GET') {
        if (!rec || rec.tenantId !== init.headers['X-Tenant-Id']) return jsonResponse(404, { error: 'not found' })
        return jsonResponse(200, { header: rec.header, lastSeq: rec.events.length - 1, revision: rec.revision })
      }
      if (sub === '/open' && init.method === 'POST') {
        if (!rec || rec.tenantId !== init.headers['X-Tenant-Id']) return jsonResponse(404, { error: 'not found' })
        if (body.access === 'write') {
          rec.generation += 1
          rec.ownerWorkerId = body.workerId
          rec.leaseExpiresAt = Date.now() + leaseTtlMs
        }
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
        if (!rec || rec.tenantId !== init.headers['X-Tenant-Id']) return jsonResponse(404, { error: 'not found' })
        const offset = Number(u.searchParams.get('offset') ?? 0)
        const limit = Number(u.searchParams.get('limit') ?? 10000)
        return jsonResponse(200, { events: rec.events.slice(offset, offset + limit) })
      }
      if (sub === '/events' && init.method === 'POST') {
        if (!rec) return jsonResponse(404, { error: 'not found' })
        if (body.generation !== rec.generation || Date.now() > rec.leaseExpiresAt) {
          return jsonResponse(409, { error: 'fencing generation mismatch or lease expired' })
        }
        rec.leaseExpiresAt = Date.now() + leaseTtlMs
        rec.events.push(...body.events)
        rec.revision += 1
        return jsonResponse(200, { lastSeq: rec.events.length - 1, revision: rec.revision })
      }
      if (sub === '/renew' && init.method === 'POST') {
        if (!rec) return jsonResponse(404, { error: 'not found' })
        if (body.generation !== rec.generation || Date.now() > rec.leaseExpiresAt) {
          return jsonResponse(409, { error: 'fencing mismatch or lease expired' })
        }
        renewCalls += 1
        rec.leaseExpiresAt = Date.now() + leaseTtlMs
        return jsonResponse(200, {
          renewed: true,
          generation: rec.generation,
          cancelRequested: Boolean(rec.cancelRequested),
        })
      }
      if (sub === '/flush' && init.method === 'POST') {
        if (!rec) return jsonResponse(404, { error: 'not found' })
        if (body.generation !== rec.generation || Date.now() > rec.leaseExpiresAt) {
          return jsonResponse(409, { error: 'fencing mismatch or lease expired' })
        }
        return jsonResponse(200, { ok: true })
      }
      if (sub === '/release' && init.method === 'POST') {
        if (rec && body.generation === rec.generation) rec.leaseExpiresAt = 0
        return jsonResponse(200, { released: true })
      }
    }

    if (u.pathname === '/internal/v1/persistence/proposals' && init.method === 'POST') {
      if (!init.headers?.['X-Delegated-Token']) return jsonResponse(401, { error: 'missing delegated token' })
      return jsonResponse(200, { proposalId: 'prop_db_mock', estimatedCredits: 40, status: 'PENDING' })
    }

    return jsonResponse(404, { error: `unhandled mock route: ${init.method} ${u.pathname}` })
  }

  return {
    sessions,
    mockFetch,
    mcpAuthTokensSeen,
    mcpToolCallsSeen,
    llmProxyHeadersSeen,
    tokenRefreshCalls,
    getRenewCalls: () => renewCalls,
  }
}

async function startTokenWorker(options = {}) {
  return startCloudWorker(options)
}

const REFRESH_URL = 'http://mock-cp.local/token/refresh'

test('rolling refresh across slow multi-round turn rotates the Bearer token on subsequent MCP calls', async () => {
  const gateway = createInMemoryControlPlaneGateway({ refreshTtlMs: 250 })
  const auth = 'local-test-auth'
  const { ctx, worker, address } = await startTokenWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 10_000,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    fetchImpl: gateway.mockFetch,
    tokenRefreshLeadMs: 100,
    minRefreshDelayMs: 20,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    const expiresAt = new Date(Date.now() + 250).toISOString()
    const res = await postTurn(baseUrl, auth, turnBody(
      'sess-rolling-1',
      '[delay:220][force-tool] 请检查角色参考图',
      { mcpToken: 'initial-token', tokenRefreshUrl: REFRESH_URL, tokenExpiresAt: expiresAt },
    ))
    assert.equal(res.status, 200)
    const frames = await readNdjson(res)
    assert.ok(
      frames.some((f) => f.type === 'turn_ended' && f.reason === 'completed'),
      JSON.stringify(frames),
    )
    assert.ok(
      gateway.tokenRefreshCalls.length >= 2,
      `expected >= 2 automatic refreshes, got ${gateway.tokenRefreshCalls.length}`,
    )
    // The refresh POST itself carries the then-current token; it rotates on
    // every round.
    assert.equal(gateway.tokenRefreshCalls[0].Authorization, 'Bearer initial-token')
    assert.equal(gateway.tokenRefreshCalls[1].Authorization, 'Bearer rotated-token-1')
    // The MCP tool call occurs after the first refresh and must use the new token.
    assert.ok(
      gateway.mcpAuthTokensSeen.includes('Bearer rotated-token-1'),
      JSON.stringify(gateway.mcpAuthTokensSeen),
    )
    assert.ok(
      gateway.mcpToolCallsSeen.some((call) => call.name === 'scenemill_character_list'),
      JSON.stringify(gateway.mcpToolCallsSeen),
    )
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('concurrent 401 on-demand refreshTurnAuth calls coalesce into one refresh', async () => {
  const gateway = createInMemoryControlPlaneGateway({
    tokenRefreshDelayMs: 50,
    refreshTtlMs: 60_000,
  })
  const auth = 'local-test-auth'
  const { ctx, worker, address } = await startTokenWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 10_000,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    fetchImpl: gateway.mockFetch,
    tokenRefreshLeadMs: 100,
    minRefreshDelayMs: 20,
  })
  const baseUrl = `http://localhost:${address.port}`
  try {
    const sessionId = 'sess-coalesce-1'
    const expiresAt = new Date(Date.now() + 60_000).toISOString() // timer will not fire
    const turnPromise = postTurn(baseUrl, auth, turnBody(
      sessionId,
      '[delay:300][force-tool] 并发刷新合并',
      { mcpToken: 'initial-token', tokenRefreshUrl: REFRESH_URL, tokenExpiresAt: expiresAt },
    ))
    // Wait until the turn has built its handle / registered turnAuth.refresh.
    await waitFor(() => gateway.mcpAuthTokensSeen.length > 0)
    await sleep(20)

    // Simulate several parallel 401 on-demand refreshes.
    const results = await Promise.all([
      worker.refreshTurnAuth(sessionId),
      worker.refreshTurnAuth(sessionId),
      worker.refreshTurnAuth(sessionId),
    ])
    assert.deepEqual(results, [true, true, true])
    assert.equal(
      gateway.tokenRefreshCalls.length,
      1,
      'mutex must coalesce concurrent refreshTurnAuth calls into one HTTP refresh',
    )

    const res = await turnPromise
    assert.equal(res.status, 200)
    const frames = await readNdjson(res)
    assert.ok(frames.some((f) => f.type === 'turn_ended'), JSON.stringify(frames))
    // The downstream MCP call after the refresh retries with the new token.
    assert.ok(
      gateway.mcpAuthTokensSeen.includes('Bearer rotated-token-1'),
      JSON.stringify(gateway.mcpAuthTokensSeen),
    )
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('token refresh timers are cleared on turn finish and on cancel', async () => {
  const gateway = createInMemoryControlPlaneGateway({ refreshTtlMs: 1000 })
  const auth = 'local-test-auth'
  const { ctx, worker, address } = await startTokenWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 10_000,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    fetchImpl: gateway.mockFetch,
    tokenRefreshLeadMs: 0,
    minRefreshDelayMs: 20,
  })
  const baseUrl = `http://localhost:${address.port}`
  const pastExpiry = new Date(Date.now() - 1000).toISOString()
  const refreshAuth = { tokenRefreshUrl: REFRESH_URL, tokenExpiresAt: pastExpiry }
  try {
    // (a) clean finish
    const finishRes = await postTurn(baseUrl, auth, turnBody('sess-clean-finish', '普通指令', refreshAuth))
    assert.equal(finishRes.status, 200)
    await readNdjson(finishRes)
    const afterFinish = gateway.tokenRefreshCalls.length
    await sleep(150)
    assert.equal(
      gateway.tokenRefreshCalls.length,
      afterFinish,
      'no /token/refresh after the turn finished',
    )

    // (b) cooperative cancel
    const cancelSessionId = 'sess-clean-cancel'
    const longPromise = postTurn(baseUrl, auth, turnBody(
      cancelSessionId,
      '[delay:2000] 慢速任务',
      refreshAuth,
    ))
    await waitFor(() => gateway.mcpAuthTokensSeen.length > 1)
    await sleep(30)
    const cancelRes = await fetch(`${baseUrl}/internal/v1/sessions/${cancelSessionId}/cancel`, {
      method: 'POST',
      headers: { 'X-Internal-Worker-Secret': auth },
    })
    assert.equal(cancelRes.status, 200)
    await readNdjson(await longPromise)
    const afterCancel = gateway.tokenRefreshCalls.length
    await sleep(150)
    assert.equal(
      gateway.tokenRefreshCalls.length,
      afterCancel,
      'no /token/refresh after the turn was cancelled',
    )
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('403 timer refresh and 409 on-demand refresh abort immediately and stop rescheduling', async () => {
  // (a) timer-triggered refresh returning 403
  {
    const gateway = createInMemoryControlPlaneGateway({ tokenRefreshStatus: 403 })
    const auth = 'local-test-auth'
    const { ctx, worker, address } = await startTokenWorker({
      port: 0,
      host: 'localhost',
      internalSecret: auth,
      idleEvictMs: 10_000,
      persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
      fetchImpl: gateway.mockFetch,
      tokenRefreshLeadMs: 0,
      minRefreshDelayMs: 20,
    })
    const baseUrl = `http://localhost:${address.port}`
    try {
      const res = await postTurn(baseUrl, auth, turnBody(
        'sess-auth-timer',
        '[delay:200] 慢速任务',
        { tokenRefreshUrl: REFRESH_URL, tokenExpiresAt: new Date(Date.now() - 1000).toISOString() },
      ))
      assert.equal(res.status, 200)
      const frames = await readNdjson(res)
      assert.ok(
        frames.some((f) => f.type === 'turn_error' && f.code === 'AUTH_REJECTED'),
        JSON.stringify(frames),
      )
      assert.equal(gateway.tokenRefreshCalls.length, 1)
      await sleep(150)
      assert.equal(gateway.tokenRefreshCalls.length, 1, '403 must stop rescheduling')
    } finally {
      await worker.drainAndClose()
      await ctx.fiber.dispose()
    }
  }

  // (b) 401 on-demand refreshTurnAuth path returning 409
  {
    const gateway = createInMemoryControlPlaneGateway({
      llmProxyStatus: 401,
      tokenRefreshStatus: 409,
    })
    const auth = 'local-test-auth'
    const { ctx, worker, address } = await startTokenWorker({
      port: 0,
      host: 'localhost',
      internalSecret: auth,
      idleEvictMs: 10_000,
      persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
      llmProxyBaseUrl: 'http://mock-cp.local/internal/agent/llm',
      fetchImpl: gateway.mockFetch,
      tokenRefreshLeadMs: 100,
      minRefreshDelayMs: 20,
    })
    const baseUrl = `http://localhost:${address.port}`
    try {
      const res = await postTurn(baseUrl, auth, turnBody(
        'sess-auth-ondemand',
        '测试按需刷新被拒',
        {
          mcpToken: 'initial-token',
          llmToken: 'old-llm-token',
          tokenRefreshUrl: REFRESH_URL,
          tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(), // timer will not fire
        },
        { provider: 'cloud-proxy', model: 'deepseek-chat' },
      ))
      assert.equal(res.status, 200)
      const frames = await readNdjson(res)
      assert.ok(
        frames.some((f) => f.type === 'turn_error' && f.code === 'AUTH_REJECTED'),
        JSON.stringify(frames),
      )
      assert.ok(gateway.llmProxyHeadersSeen.length >= 1, 'the 401 must come from the LLM proxy')
      assert.equal(gateway.tokenRefreshCalls.length, 1)
      await sleep(150)
      assert.equal(gateway.tokenRefreshCalls.length, 1, '409 must stop rescheduling')
    } finally {
      await worker.drainAndClose()
      await ctx.fiber.dispose()
    }
  }
})
