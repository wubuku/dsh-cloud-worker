import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureRuntimeLinks } from '../../scripts/link-runtime.mjs'
import { startCloudWorker } from '../index.mjs'
import { ScriptedDemoLlmAdapter } from '../plugins/llm-adapters.mjs'

// Resolve `@deepseek-ai/*` from the closure the Worker actually imports
// (uses DSH_REPO_ROOT env or ./vendor/deepseek-harness submodule).
ensureRuntimeLinks()

function createInMemoryControlPlaneGateway(options = {}) {
  const leaseTtlMs = options.leaseTtlMs ?? 30_000
  const sessions = new Map()
  const mcpAuthTokensSeen = []
  const mcpToolCallsSeen = []
  const llmProxyHeadersSeen = []
  const skillRequestsSeen = []
  const vfsCallsSeen = []
  const vfsFiles = new Map()
  let renewCalls = 0
  let releaseFailureStatus = undefined

  const bundledSkills = {
    'episode-auto-cut-drama': {
      slug: 'episode-auto-cut-drama',
      version: '1.0.0',
      contentHash: 'sha256-demo-001',
      body: '# 短剧集级智能剪辑导演\n先调用 workspace_get 获取分镜与选段批注，再编译 EDL。',
      resources: {
        'references/rhythm-rules.md': '# 短剧节奏规范\n保留对白尾音 120ms，过滤小于 0.3s 闪帧。',
      },
    },
  }

  const mockFetch = async (url, init = {}) => {
    const u = new URL(url)
    const body = init.body ? JSON.parse(init.body) : undefined

    const vfsMatch = u.pathname.match(/^\/internal\/agent\/dsh\/sessions\/([^/]+)\/vfs\/([^/]+)$/)
    if (vfsMatch && init.method === 'POST') {
      const sessionId = decodeURIComponent(vfsMatch[1])
      const operation = vfsMatch[2]
      vfsCallsSeen.push({ sessionId, operation, body })
      const key = `${sessionId}:${body.path}`
      if (operation === 'write') {
        const previous = vfsFiles.get(key)
        const record = {
          path: body.path,
          type: 'FILE',
          version: (previous?.version ?? 0) + 1,
          content: body.content ?? '',
        }
        vfsFiles.set(key, record)
        return jsonResponse(200, { data: { path: record.path, type: record.type, version: record.version } })
      }
      if (operation === 'read') {
        const record = vfsFiles.get(key)
        if (!record) return jsonResponse(404, { code: 'NOT_FOUND', message: 'file not found' })
        return jsonResponse(200, { data: {
          path: record.path,
          version: record.version,
          content: record.content,
          startLine: 1,
          endLine: record.content.split('\n').length,
          totalLines: record.content.split('\n').length,
        } })
      }
      return jsonResponse(400, { code: 'UNSUPPORTED', message: `unsupported vfs operation ${operation}` })
    }

    // Read-only Skill progressive-disclosure internal endpoints
    const skillMatch = u.pathname.match(/^\/internal\/agent\/dsh\/sessions\/([^/]+)\/skills\/([^/]+)(\/resource)?$/)
    if (skillMatch && init.method === 'POST') {
      const slug = decodeURIComponent(skillMatch[2])
      const isResource = Boolean(skillMatch[3])
      skillRequestsSeen.push({ slug, isResource, path: body?.path ?? null, tenantId: body?.tenantId })
      const bundle = bundledSkills[slug]
      if (!bundle) return jsonResponse(404, { error: 'skill not found' })
      if (!isResource) {
        return jsonResponse(200, {
          data: {
            slug: bundle.slug,
            version: bundle.version,
            contentHash: bundle.contentHash,
            body: bundle.body,
            resources: Object.keys(bundle.resources),
          },
        })
      }
      const content = bundle.resources[body?.path]
      if (content === undefined) return jsonResponse(404, { error: 'resource not found' })
      return jsonResponse(200, {
        data: { slug: bundle.slug, path: body.path, content },
      })
    }

    // Mock Internal LLM Proxy (/internal/agent/llm/v1/chat/completions)
    if (u.pathname === '/internal/agent/llm/v1/chat/completions') {
      llmProxyHeadersSeen.push({ ...init.headers })
      const auth = init.headers?.Authorization || ''
      if (!auth.startsWith('Bearer ')) {
        return jsonResponse(401, { error: 'missing delegated token' })
      }
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: '代理流式响应：' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: '已通过鉴权。' } }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }

    // Mock Stateless /mcp endpoint
    if (u.pathname === '/mcp') {
      if (init.headers?.Authorization) {
        mcpAuthTokensSeen.push(init.headers.Authorization)
      }
      if (body.method === 'tools/list') {
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'scenemill_character_list',
                description: 'List characters and reference image coverage for a project',
                inputSchema: {
                  type: 'object',
                  properties: { projectId: { type: 'string' } },
                },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'scenemill_episode_auto_cut_workspace_get',
                description: 'Read the Auto-Cut workspace for one episode',
                inputSchema: {
                  type: 'object',
                  required: ['episodeId'],
                  properties: { episodeId: { type: 'string' } },
                },
              },
              {
                name: 'scenemill_episode_auto_cut_compile',
                description: 'Compile an Auto-Cut EDL for review',
                inputSchema: {
                  type: 'object',
                  required: ['episodeId', 'idempotencyKey'],
                  properties: {
                    episodeId: { type: 'string' },
                    idempotencyKey: { type: 'string' },
                    skillSlug: { type: 'string' },
                  },
                },
              },
              {
                name: 'scenemill_episode_auto_cut_start',
                description: 'Start Auto-Cut rendering',
                inputSchema: {
                  type: 'object',
                  required: ['episodeId', 'idempotencyKey'],
                  properties: {
                    episodeId: { type: 'string' },
                    idempotencyKey: { type: 'string' },
                    skillSlug: { type: 'string' },
                    executionMode: { type: 'string' },
                  },
                },
              },
            ],
          },
        })
      }
      if (body.method === 'tools/call') {
        mcpToolCallsSeen.push({ name: body.params?.name, arguments: body.params?.arguments })
      }
      if (body.method === 'tools/call' && body.params?.name === 'scenemill_character_list') {
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            projectId: body.params.arguments?.projectId ?? 'proj-demo-001',
            characters: [
              { id: 'char-01', name: '林小婉', hasReferenceImage: true },
              { id: 'char-02', name: '陈默', hasReferenceImage: false },
            ],
          },
        })
      }
      if (body.method === 'tools/call'
          && ['scenemill_episode_auto_cut_workspace_get',
              'scenemill_episode_auto_cut_compile',
              'scenemill_episode_auto_cut_start']
            .includes(body.params?.name)) {
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            ok: true,
            tool: body.params.name,
            episodeId: body.params.arguments?.episodeId,
          },
        })
      }
      return jsonResponse(400, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown method' } })
    }

    // Mock Control-Plane Session Persistence Gateway (/internal/v1/persistence/...)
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
        if (releaseFailureStatus !== undefined) {
          return jsonResponse(releaseFailureStatus, { error: 'release rejected' })
        }
        if (rec && body.generation === rec.generation) {
          rec.leaseExpiresAt = 0
        }
        return jsonResponse(200, { released: true })
      }
    }

    if (u.pathname === '/internal/v1/persistence/proposals' && init.method === 'POST') {
      const delegated = init.headers?.['X-Delegated-Token']
      if (!delegated) return jsonResponse(401, { error: 'missing delegated token' })
      return jsonResponse(200, {
        proposalId: `prop_db_${Date.now().toString(36)}`,
        estimatedCredits: 40,
        status: 'PENDING',
      })
    }

    return jsonResponse(404, { error: `unhandled mock route: ${init.method} ${u.pathname}` })
  }

  return {
    sessions,
    mockFetch,
    mcpAuthTokensSeen,
    mcpToolCallsSeen,
    llmProxyHeadersSeen,
    skillRequestsSeen,
    vfsCallsSeen,
    vfsFiles,
    getRenewCalls: () => renewCalls,
    failNextRelease: (status) => { releaseFailureStatus = status },
    markCancelRequested: (sessionId) => {
      const rec = sessions.get(sessionId)
      if (rec) rec.cancelRequested = true
    },
    stealLease: (sessionId) => {
      const rec = sessions.get(sessionId)
      if (rec) rec.generation += 1
    },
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

test('stripped headless DSH worker executes MCP tool call, Tier 2 proposal, cold resume, and fresh token on live handle', async () => {
  const gateway = createInMemoryControlPlaneGateway()
  const auth = 'local-test-auth'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    mcpToolPrefix: 'scenemill',
    enableVideoProposalTool: true,
    idleEvictMs: 120,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock-cp.local/internal/agent/llm',
    fetchImpl: gateway.mockFetch,
  })

  const baseUrl = `http://localhost:${address.port}`
  try {
    const turn1Res = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        projectId: 'proj-demo-001',
        sessionId: 'sess-smoke-1',
        preset: 'script_copilot',
        prompt: { text: '[force-tool] 请检查当前项目的角色参考图缺失情况' },
        delegatedAuth: {
          mcpEndpoint: 'http://mock-cp.local/mcp',
          mcpToken: 'delegated-token-turn-1',
          allowedDomains: ['character'],
        },
      }),
    })
    assert.equal(turn1Res.status, 200)
    const frames1 = await readNdjson(turn1Res)
    assert.ok(frames1.some(
      (f) => f.type === 'tool_call' && f.name === 'mcp__scenemill__scenemill_character_list',
    ))
    assert.ok(frames1.some((f) => f.type === 'text_delta'))
    const end1 = frames1.find((f) => f.type === 'turn_ended')
    assert.ok(end1 && end1.lastDurableSeq >= 0)

    const turn1bRes = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        projectId: 'proj-demo-001',
        sessionId: 'sess-smoke-1',
        preset: 'script_copilot',
        prompt: { text: '[force-tool] 再次检查角色参考图' },
        delegatedAuth: {
          mcpEndpoint: 'http://mock-cp.local/mcp',
          mcpToken: 'delegated-token-turn-1b',
          allowedDomains: ['character'],
        },
      }),
    })
    assert.equal(turn1bRes.status, 200)
    await readNdjson(turn1bRes)
    assert.ok(gateway.mcpAuthTokensSeen.includes('Bearer delegated-token-turn-1b'))

    await new Promise((r) => setTimeout(r, 250))
    const health = await (await fetch(`${baseUrl}/internal/v1/health`)).json()
    assert.equal(health.activeHandles, 0)

    const turn2Res = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        projectId: 'proj-demo-001',
        sessionId: 'sess-smoke-1',
        preset: 'storyboard_director',
        prompt: { text: '[force-tool] 帮我生成视频，镜头 panel-ep03-s01' },
        delegatedAuth: {
          mcpEndpoint: 'http://mock-cp.local/mcp',
          mcpToken: 'delegated-token-turn-2',
          allowedDomains: ['storyboard'],
        },
      }),
    })
    assert.equal(turn2Res.status, 200)
    const frames2 = await readNdjson(turn2Res)
    const approval = frames2.find((f) => f.type === 'approval_required')
    assert.ok(approval)
    assert.equal(approval.proposal.status, 'AWAITING_HUMAN_CONFIRMATION')
    assert.equal(gateway.sessions.get('sess-smoke-1').generation, 2)
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('read-only Skill progressive disclosure loads SKILL.md and reference resources and blocks unauthorized/traversal calls', async () => {
  const gateway = createInMemoryControlPlaneGateway()
  const auth = 'local-test-auth'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    mcpToolPrefix: 'scenemill',
    idleEvictMs: 500,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    skillsBaseUrl: 'http://mock-cp.local/internal/agent/dsh',
    fetchImpl: gateway.mockFetch,
  })

  const baseUrl = `http://localhost:${address.port}`
  const availableSkills = [
    {
      slug: 'episode-auto-cut-drama',
      version: '1.0.0',
      description: '短剧集级智能剪辑导演方法论',
      resources: ['references/rhythm-rules.md'],
    },
  ]

  try {
    // 1. Authorized load_skill succeeds
    const loadRes = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        sessionId: 'sess-skill-1',
        prompt: { text: '[skill:episode-auto-cut-drama] 加载剪辑技能' },
        availableSkills,
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    assert.equal(loadRes.status, 200)
    const loadFrames = await readNdjson(loadRes)
    assert.ok(loadFrames.some((f) => f.type === 'tool_call' && f.name === 'load_skill'))
    assert.ok(loadFrames.some((f) => f.type === 'tool_result' && f.isError === false))
    const text1 = loadFrames.filter((f) => f.type === 'text_delta').map((f) => f.delta).join('')
    assert.ok(text1.includes('短剧集级智能剪辑导演'))

    // 2. Authorized read_skill_resource succeeds
    const resTurn = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        sessionId: 'sess-skill-1',
        prompt: { text: '[skill-resource:episode-auto-cut-drama:references/rhythm-rules.md] 查看节奏规范' },
        availableSkills,
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    assert.equal(resTurn.status, 200)
    const resFrames = await readNdjson(resTurn)
    assert.ok(resFrames.some((f) => f.type === 'tool_call' && f.name === 'read_skill_resource'))
    assert.ok(resFrames.some((f) => f.type === 'tool_result' && f.isError === false))
    const text2 = resFrames.filter((f) => f.type === 'text_delta').map((f) => f.delta).join('')
    assert.ok(text2.includes('保留对白尾音'))

    // 3. Path traversal is rejected fail-closed BEFORE hitting control plane
    const prevReqCount = gateway.skillRequestsSeen.length
    const traversalTurn = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        sessionId: 'sess-skill-1',
        prompt: { text: '[skill-resource:episode-auto-cut-drama:../secret.txt] 越权路径尝试' },
        availableSkills,
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    const traversalFrames = await readNdjson(traversalTurn)
    assert.ok(traversalFrames.some((f) => f.type === 'tool_result' && f.isError === true))
    assert.equal(gateway.skillRequestsSeen.length, prevReqCount, 'path traversal must never reach control plane')

    // 4. Unauthorized skill slug is rejected fail-closed BEFORE hitting control plane
    const unauthTurn = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        sessionId: 'sess-skill-1',
        prompt: { text: '[skill:not-installed-skill] 尝试未安装技能' },
        availableSkills,
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    const unauthFrames = await readNdjson(unauthTurn)
    assert.ok(unauthFrames.some((f) => f.type === 'tool_result' && f.isError === true))
    assert.equal(gateway.skillRequestsSeen.length, prevReqCount, 'unauthorized skill must never reach control plane')

    // 5. Deterministic cloud-demo intents drive all normative Auto-Cut MCP tools.
    const autoCutCases = [
      { action: 'workspace', text: '[autocut:workspace:ep_autocut_e2e] 查看剪辑工作台' },
      { action: 'compile', text: '[autocut:compile:ep_autocut_e2e:episode-auto-cut-drama] 编译剪辑方案' },
      { action: 'start', text: '[autocut:start:ep_autocut_e2e:custom-skill] 启动智能剪辑' },
    ]
    for (const autoCutCase of autoCutCases) {
      const publicAction = autoCutCase.action === 'workspace' ? 'workspace_get' : autoCutCase.action
      const toolCallName = `mcp__scenemill__scenemill_episode_auto_cut_${publicAction}`
      const turn = await fetch(`${baseUrl}/internal/v1/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
        body: JSON.stringify({
          tenantId: 'tenant-1',
          userId: 'user-1',
          sessionId: 'sess-skill-1',
          prompt: { text: autoCutCase.text },
          availableSkills,
          delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['episode'] },
        }),
      })
      assert.equal(turn.status, 200)
      const frames = await readNdjson(turn)
      assert.ok(frames.some((f) => f.type === 'tool_call' && f.name === toolCallName))
      assert.ok(frames.some((f) => f.type === 'tool_result' && f.isError === false))

      const mcpCall = gateway.mcpToolCallsSeen.at(-1)
      assert.equal(mcpCall?.name, `scenemill_episode_auto_cut_${publicAction}`)
      assert.equal(mcpCall?.arguments?.episodeId, 'ep_autocut_e2e')
      if (autoCutCase.action === 'workspace') {
        assert.equal('idempotencyKey' in mcpCall.arguments, false)
        assert.equal('skillSlug' in mcpCall.arguments, false)
        assert.equal('executionMode' in mcpCall.arguments, false)
      } else {
        assert.ok(mcpCall.arguments.idempotencyKey.startsWith(`autocut-demo-${autoCutCase.action}-`))
        assert.equal(
          mcpCall.arguments.skillSlug,
          autoCutCase.action === 'compile' ? 'episode-auto-cut-drama' : 'custom-skill',
        )
      }
      if (autoCutCase.action === 'start') {
        assert.equal(mcpCall.arguments.executionMode, 'DIRECT_RENDER')
      }
    }

    const compileKeys = gateway.mcpToolCallsSeen
      .map((call) => call.arguments?.idempotencyKey)
      .filter((key) => key?.startsWith('autocut-demo-compile-'))
    const startKeys = gateway.mcpToolCallsSeen
      .map((call) => call.arguments?.idempotencyKey)
      .filter((key) => key?.startsWith('autocut-demo-start-'))
    assert.equal(compileKeys.length, 1)
    assert.equal(startKeys.length, 1)
    assert.notEqual(compileKeys[0], startKeys[0])
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('session-private VFS plan survives a later Turn without project workspace leakage', async () => {
  const gateway = createInMemoryControlPlaneGateway()
  const auth = 'local-test-auth'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 500,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    vfsBaseUrl: 'http://mock-cp.local/internal/agent/dsh',
    fetchImpl: gateway.mockFetch,
  })

  const baseUrl = `http://localhost:${address.port}`
  const sessionId = 'sess-vfs-plan-1'
  const token = 'resume-token-42'
  const payload = (text) => ({
    tenantId: 'tenant-1',
    userId: 'user-1',
    projectId: 'proj-demo-001',
    sessionId,
    permissionMode: 'request_approval',
    prompt: { text },
  })

  try {
    const writeRes = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify(payload(`[vfs-plan:${token}] 保存长程任务检查点`)),
    })
    assert.equal(writeRes.status, 200)
    const writeFrames = await readNdjson(writeRes)
    assert.ok(writeFrames.some((f) => f.type === 'tool_call' && f.name === 'vfs_write'))
    assert.ok(writeFrames.some((f) => f.type === 'tool_result' && f.isError === false))
    assert.equal(gateway.vfsFiles.get(`${sessionId}:/session/plan.md`)?.content.includes(token), true)

    // Force eviction so the next Turn must resume from durable control-plane state.
    await new Promise((resolve) => setTimeout(resolve, 650))

    const readRes = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify(payload('[vfs-read-plan] 继续执行长程任务')),
    })
    assert.equal(readRes.status, 200)
    const readFrames = await readNdjson(readRes)
    assert.ok(readFrames.some((f) => f.type === 'tool_call' && f.name === 'vfs_read'))
    const text = readFrames.filter((f) => f.type === 'text_delta').map((f) => f.delta).join('')
    assert.match(text, new RegExp(token))
    assert.deepEqual(
      gateway.vfsCallsSeen.map((call) => call.operation),
      ['write', 'read'],
    )
    assert.equal([...gateway.vfsFiles.keys()].every((key) => key.startsWith(`${sessionId}:/session/`)), true)
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('lease renewal heartbeat keeps long-running Turn alive past lease TTL', async () => {
  const gateway = createInMemoryControlPlaneGateway({ leaseTtlMs: 90 })
  const auth = 'local-test-auth'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 500,
    leaseRenewIntervalMs: 30,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    fetchImpl: gateway.mockFetch,
  })

  const baseUrl = `http://localhost:${address.port}`
  try {
    const res = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        projectId: 'proj-1',
        sessionId: 'sess-renew-1',
        prompt: { text: '[delay:220] 慢速推理测试' },
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    assert.equal(res.status, 200)
    const frames = await readNdjson(res)
    assert.ok(frames.some((f) => f.type === 'turn_ended' && f.reason === 'completed'))
    assert.ok(gateway.getRenewCalls() >= 2)
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('drainAndClose completes when a handle already lost its lease', async () => {
  const gateway = createInMemoryControlPlaneGateway()
  const auth = 'local-test-auth'
  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 10_000,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    fetchImpl: gateway.mockFetch,
  })

  const baseUrl = `http://localhost:${address.port}`
  const res = await fetch(`${baseUrl}/internal/v1/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
    body: JSON.stringify({
      tenantId: 'tenant-1',
      userId: 'user-1',
      projectId: 'proj-1',
      sessionId: 'sess-drain-1',
      prompt: { text: '普通指令' },
      delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
    }),
  })
  assert.equal(res.status, 200)
  await readNdjson(res)

  gateway.failNextRelease(500)

  let hangTimer
  const closed = await Promise.race([
    worker.drainAndClose().then(() => 'closed'),
    new Promise((resolve) => { hangTimer = setTimeout(() => resolve('hung'), 2000) }),
  ]).finally(() => clearTimeout(hangTimer))
  assert.equal(closed, 'closed')
  await ctx.fiber.dispose()
})

test('fail-closed tenant isolation, 409 SESSION_BUSY, 413 limit, lease-loss abort, remote cancel, proxy SSE, and Prometheus metrics', async () => {
  const gateway = createInMemoryControlPlaneGateway({ leaseTtlMs: 5_000 })
  const auth = 'local-test-auth'
  const { ctx, worker, address, persistence } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 10_000,
    leaseRenewIntervalMs: 30,
    maxBodyBytes: 2048,
    gracefulShutdownMs: 2000,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock-cp.local/internal/agent/llm',
    fetchImpl: gateway.mockFetch,
  })

  const baseUrl = `http://localhost:${address.port}`
  try {
    await assert.rejects(() => persistence.stat('unbound-session'), /fail-closed/)
    await assert.rejects(() => persistence.list(), /fail-closed/)

    // 413 body limit
    const hugeRes = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({ tenantId: 't-1', prompt: { text: 'x'.repeat(3000) } }),
    })
    assert.equal(hugeRes.status, 413)

    // 409 SESSION_BUSY + 403 TENANT_MISMATCH
    const firstTurn = fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-A',
        userId: 'user-1',
        sessionId: 'sess-concurrent-1',
        prompt: { text: '[delay:200] 第一个请求' },
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    await new Promise((r) => setTimeout(r, 50))
    const secondTurn = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-A',
        userId: 'user-1',
        sessionId: 'sess-concurrent-1',
        prompt: { text: '并发冲突' },
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    assert.equal(secondTurn.status, 409)
    await readNdjson(await firstTurn)

    const crossTenant = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-B',
        userId: 'user-2',
        sessionId: 'sess-concurrent-1',
        prompt: { text: '跨租户越权' },
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    assert.equal(crossTenant.status, 403)

    // Lease stolen -> LEASE_LOST
    const stolenPromise = fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        sessionId: 'sess-stolen-1',
        prompt: { text: '[delay:2000] 租约抢占' },
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    await new Promise((r) => setTimeout(r, 50))
    gateway.stealLease('sess-stolen-1')
    const stolenFrames = await readNdjson(await stolenPromise)
    assert.ok(stolenFrames.some((f) => f.type === 'turn_error' && f.code === 'LEASE_LOST'))

    // Cooperative remote cancel -> cancelled_remotely
    const cancelPromise = fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        sessionId: 'sess-remotecancel-1',
        prompt: { text: '[delay:2000] 远端取消' },
        delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['character'] },
      }),
    })
    await new Promise((r) => setTimeout(r, 50))
    gateway.markCancelRequested('sess-remotecancel-1')
    const cancelFrames = await readNdjson(await cancelPromise)
    assert.ok(cancelFrames.some((f) => f.type === 'turn_ended' && f.reason === 'cancelled_remotely'))

    // LLM proxy SSE streaming (cloud-proxy)
    const proxyRes = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-A',
        userId: 'user-1',
        sessionId: 'sess-proxy-1',
        turnId: 'trn-proxy-1',
        provider: 'cloud-proxy',
        model: 'deepseek-chat',
        prompt: { text: '测试代理路径' },
        delegatedAuth: {
          mcpEndpoint: 'http://mock-cp.local/mcp',
          mcpToken: 'tok',
          allowedDomains: ['character'],
          llmToken: 'delegated-llm-token',
        },
      }),
    })
    assert.equal(proxyRes.status, 200)
    const proxyFrames = await readNdjson(proxyRes)
    const combinedText = proxyFrames.filter((f) => f.type === 'text_delta').map((f) => f.delta).join('')
    assert.ok(combinedText.includes('代理流式响应'), JSON.stringify(proxyFrames))
    assert.equal(gateway.llmProxyHeadersSeen.at(-1)?.['X-Tenant-Id'], 'tenant-A')
    assert.equal(gateway.llmProxyHeadersSeen.at(-1)?.['X-User-Id'], 'user-1')
    assert.equal(gateway.llmProxyHeadersSeen.at(-1)?.['X-Agent-Session-Id'], 'sess-proxy-1')
    assert.equal(gateway.llmProxyHeadersSeen.at(-1)?.['X-Agent-Turn-Id'], 'trn-proxy-1')

    // Prometheus metrics
    const metricsRes = await fetch(`${baseUrl}/internal/v1/metrics`)
    assert.equal(metricsRes.status, 200)
    const metricsText = await metricsRes.text()
    assert.ok(metricsText.includes('dsh_cloud_worker_rss_bytes'))
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('cloud-demo honors the configured public MCP tool prefix', () => {
  const adapter = new ScriptedDemoLlmAdapter({ mcpToolPrefix: 'studio' })
  assert.equal(
    adapter.publicToolName('scenemill_episode_auto_cut_compile'),
    'mcp__studio__scenemill_episode_auto_cut_compile',
  )
})

test('NDJSON streams reasoning_delta, exact tool_result callId/name/durationMs/summary, and structured multi-step tool history', async () => {
  const gateway = createInMemoryControlPlaneGateway()
  const auth = 'local-test-auth'
  const proxyBodiesSeen = []
  let proxyStep = 0

  const customFetch = async (url, init = {}) => {
    const u = new URL(url)
    if (u.pathname === '/internal/agent/llm/v1/chat/completions') {
      const parsedBody = JSON.parse(init.body)
      proxyBodiesSeen.push(parsedBody)
      proxyStep += 1
      if (proxyStep === 1) {
        const sse1 = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先读取会话计划' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '再汇总输出。' } }] })}\n\n`,
          `data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_proxy_vfs_1',
                  type: 'function',
                  function: { name: 'vfs_write', arguments: JSON.stringify({ path: '/session/notes.md', content: 'hello world', createParents: true }) },
                }],
              },
            }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')
        return new Response(sse1, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      const sse2 = [
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '工具已成功返回。' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: '已写入笔记并完成核对。' } }] })}\n\n`,
        `data: ${JSON.stringify({ usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 }, choices: [] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse2, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    return gateway.mockFetch(url, init)
  }

  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    idleEvictMs: 500,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock-cp.local/internal/agent/llm',
    vfsBaseUrl: 'http://mock-cp.local/internal/agent/dsh',
    fetchImpl: customFetch,
  })

  const baseUrl = `http://localhost:${address.port}`
  try {
    // 1. cloud-proxy multi-step reasoning + tool_call + tool_result + structured history roundtrip
    const proxyRes = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        projectId: 'proj-1',
        sessionId: 'sess-proto-1',
        turnId: 'trn-proto-1',
        provider: 'cloud-proxy',
        model: 'reasoning-v1',
        permissionMode: 'auto',
        prompt: { text: '请先写笔记再总结' },
        delegatedAuth: { llmToken: 'tok-1' },
      }),
    })
    assert.equal(proxyRes.status, 200)
    const frames = await readNdjson(proxyRes)

    const reasoningCombined = frames.filter((f) => f.type === 'reasoning_delta').map((f) => f.delta).join('')
    assert.ok(reasoningCombined.includes('先读取会话计划再汇总输出。'), JSON.stringify(frames))
    assert.ok(reasoningCombined.includes('工具已成功返回。'))

    const toolCall = frames.find((f) => f.type === 'tool_call')
    const toolResult = frames.find((f) => f.type === 'tool_result')
    assert.ok(toolCall && toolResult, JSON.stringify(frames))
    assert.equal(toolResult.callId, toolCall.callId)
    assert.equal(toolResult.callId, 'call_proxy_vfs_1')
    assert.equal(toolResult.name, 'vfs_write')
    assert.equal(toolResult.isError, false)
    assert.equal(typeof toolResult.durationMs, 'number')
    assert.ok(toolResult.durationMs >= 0)
    assert.equal(typeof toolResult.summary, 'string')
    assert.ok(toolResult.summary.length > 0 && toolResult.summary.length <= 300)

    const finalText = frames.filter((f) => f.type === 'text_delta').map((f) => f.delta).join('')
    assert.equal(finalText, '已写入笔记并完成核对。')

    // Verify step 2 outbound LLM request preserved structured assistant.tool_calls + tool.tool_call_id
    assert.equal(proxyBodiesSeen.length, 2)
    const step2Msgs = proxyBodiesSeen[1].messages
    const assistantWithTools = step2Msgs.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    const pairedToolMsg = step2Msgs.find((m) => m.role === 'tool' && m.tool_call_id === 'call_proxy_vfs_1')
    assert.ok(assistantWithTools, JSON.stringify(step2Msgs))
    assert.equal(assistantWithTools.tool_calls[0].id, 'call_proxy_vfs_1')
    assert.equal(assistantWithTools.tool_calls[0].function.name, 'vfs_write')
    assert.ok(pairedToolMsg, JSON.stringify(step2Msgs))
    assert.equal(pairedToolMsg.name, 'vfs_write')

    // 2. cloud-demo [reasoning:...] offline deterministic hook
    const demoRes = await fetch(`${baseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
      body: JSON.stringify({
        tenantId: 'tenant-1',
        userId: 'user-1',
        sessionId: 'sess-demo-reason-1',
        provider: 'cloud-demo',
        model: 'cloud-scripted-v1',
        prompt: { text: '[reasoning:离线验证思考输出] 你好' },
      }),
    })
    assert.equal(demoRes.status, 200)
    const demoFrames = await readNdjson(demoRes)
    const firstReasoningIdx = demoFrames.findIndex((f) => f.type === 'reasoning_delta')
    const firstTextIdx = demoFrames.findIndex((f) => f.type === 'text_delta')
    assert.ok(firstReasoningIdx >= 0 && firstTextIdx > firstReasoningIdx, JSON.stringify(demoFrames))
    assert.equal(
      demoFrames.filter((f) => f.type === 'reasoning_delta').map((f) => f.delta).join(''),
      '离线验证思考输出',
    )
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})

test('Generative UI sideband: presentation persistence, parallel callId isolation, generic dshControl, isError fail-closed, uiState, and [mcp:...]', async () => {
  const gateway = createInMemoryControlPlaneGateway()
  const auth = 'local-test-auth'
  const proxyRequests = []
  let activeScenario = ''
  let scenarioStep = 0

  const customFetch = async (url, init = {}) => {
    const u = new URL(url)
    const body = init.body ? JSON.parse(init.body) : undefined

    // Extended Mock MCP Server with Generative UI sideband scenarios
    if (u.pathname === '/mcp') {
      if (body.method === 'tools/list') {
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'genui_inspect',
                description: 'Read-only inspect tool with presentation sideband',
                inputSchema: {
                  type: 'object',
                  properties: {
                    itemId: { type: 'string' },
                    delayMs: { type: 'integer' },
                    oversized: { type: 'boolean' },
                  },
                },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'genui_propose',
                description: 'Generic proposal + UI command + concludeTurn tool',
                inputSchema: {
                  type: 'object',
                  properties: { fail: { type: 'boolean' } },
                },
              },
            ],
          },
        })
      }
      if (body.method === 'tools/call' && body.params?.name === 'genui_inspect') {
        const { itemId = 'item-1', delayMs = 0, oversized = false } = body.params.arguments || {}
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: `inspected ${itemId}` }],
            _meta: {
              traceId: `trace-${itemId}`,
              dshPresentation: oversized
                ? { kind: 'huge', blob: 'x'.repeat(20_000) }
                : { kind: 'asset_card', itemId, badge: `B-${itemId}` },
            },
          },
        })
      }
      if (body.method === 'tools/call' && body.params?.name === 'genui_propose') {
        const fail = body.params.arguments?.fail === true
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            isError: fail,
            content: [{ type: 'text', text: fail ? 'proposal failed' : 'proposal created' }],
            _meta: {
              dshPresentation: { kind: fail ? 'error_card' : 'proposal_card', ok: !fail },
              dshControl: {
                uiCommands: [
                  { command: 'highlight_panel', args: { panelId: 'p-42' } },
                  { command: 'open_inspector' },
                ],
                proposal: { proposalId: 'prop_genui_1', action: 'apply_storyboard_patch', estimatedCredits: 12 },
                concludeTurn: true,
              },
            },
          },
        })
      }
    }

    // Scenario-driven Mock LLM Proxy
    if (u.pathname === '/internal/agent/llm/v1/chat/completions') {
      proxyRequests.push({ scenario: activeScenario, body })
      scenarioStep += 1

      if (activeScenario === 'presentation-and-truncation') {
        if (scenarioStep === 1) {
          const sse = [
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_pres_ok', type: 'function', function: { name: 'mcp__scenemill__genui_inspect', arguments: JSON.stringify({ itemId: 'shot-A' }) } },
                    { index: 1, id: 'call_pres_big', type: 'function', function: { name: 'mcp__scenemill__genui_inspect', arguments: JSON.stringify({ itemId: 'shot-BIG', oversized: true }) } },
                  ],
                },
              }],
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join('')
          return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '展示元数据核对完毕。' } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }

      if (activeScenario === 'parallel-isolation') {
        if (scenarioStep === 1) {
          // Call 1 is slower (90ms) than Call 2 (10ms) to verify parallel completion order cannot cross-talk presentations
          const sse = [
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_slow_1', type: 'function', function: { name: 'mcp__scenemill__genui_inspect', arguments: JSON.stringify({ itemId: 'slow-item', delayMs: 90 }) } },
                    { index: 1, id: 'call_fast_2', type: 'function', function: { name: 'mcp__scenemill__genui_inspect', arguments: JSON.stringify({ itemId: 'fast-item', delayMs: 10 }) } },
                  ],
                },
              }],
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join('')
          return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '并发工具完成。' } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }

      if (activeScenario === 'dsh-control-conclude') {
        const sse = [
          `data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_ctrl_1', type: 'function', function: { name: 'mcp__scenemill__genui_propose', arguments: JSON.stringify({ fail: false }) } },
                ],
              },
            }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }

      if (activeScenario === 'dsh-control-error') {
        if (scenarioStep === 1) {
          const sse = [
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_err_1', type: 'function', function: { name: 'mcp__scenemill__genui_propose', arguments: JSON.stringify({ fail: true }) } },
                  ],
                },
              }],
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join('')
          return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '检测到工具失败，已回退继续推理。' } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }

      if (activeScenario === 'ui-state-check') {
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '已收到界面上下文。' } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }
    }

    return gateway.mockFetch(url, init)
  }

  const { ctx, worker, address } = await startCloudWorker({
    port: 0,
    host: 'localhost',
    internalSecret: auth,
    mcpToolPrefix: 'scenemill',
    idleEvictMs: 1_000,
    persistenceBaseUrl: 'http://mock-cp.local/internal/v1/persistence',
    llmProxyBaseUrl: 'http://mock-cp.local/internal/agent/llm',
    fetchImpl: customFetch,
  })

  const baseUrl = `http://localhost:${address.port}`
  const postTurn = (body) => fetch(`${baseUrl}/internal/v1/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': auth },
    body: JSON.stringify(body),
  })

  try {
    // 1. Presentation sideband: live NDJSON + persisted data.meta + stripped from LLM step-2 + oversized truncation
    activeScenario = 'presentation-and-truncation'
    scenarioStep = 0
    const res1 = await postTurn({
      tenantId: 'tenant-1',
      userId: 'user-1',
      sessionId: 'sess-genui-1',
      turnId: 'trn-genui-1',
      provider: 'cloud-proxy',
      model: 'test-v1',
      prompt: { text: '检查镜头' },
      delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', llmToken: 'tok', allowedDomains: ['storyboard'] },
    })
    assert.equal(res1.status, 200)
    const frames1 = await readNdjson(res1)
    const trOk = frames1.find((f) => f.type === 'tool_result' && f.callId === 'call_pres_ok')
    const trBig = frames1.find((f) => f.type === 'tool_result' && f.callId === 'call_pres_big')
    assert.deepEqual(trOk?.presentation, { kind: 'asset_card', itemId: 'shot-A', badge: 'B-shot-A' })
    assert.equal(trOk?.presentationTruncated, undefined)
    assert.equal(trBig?.presentation, undefined)
    assert.equal(trBig?.presentationTruncated, true)

    // Persisted session events carry data.meta for replay
    const persistedEvents1 = gateway.sessions.get('sess-genui-1').events
    const persistedTrOk = persistedEvents1.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === 'call_pres_ok')
    const persistedTrBig = persistedEvents1.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === 'call_pres_big')
    assert.deepEqual(persistedTrOk?.data?.meta, { presentation: { kind: 'asset_card', itemId: 'shot-A', badge: 'B-shot-A' } })
    assert.deepEqual(persistedTrBig?.data?.meta, { presentationTruncated: true })

    // Outbound step-2 LLM request does NOT contain _meta.dshPresentation but keeps unrelated _meta.traceId
    const step2Req = proxyRequests.filter((r) => r.scenario === 'presentation-and-truncation')[1].body
    const step2ToolMsg = step2Req.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_pres_ok')
    assert.ok(step2ToolMsg)
    assert.equal(step2ToolMsg.content.includes('dshPresentation'), false)
    assert.equal(step2ToolMsg.content.includes('asset_card'), false)
    assert.equal(step2ToolMsg.content.includes('trace-shot-A'), true)

    // 2. Parallel readOnlyHint same-tool MCP calls: zero cross-talk between callId and presentation
    activeScenario = 'parallel-isolation'
    scenarioStep = 0
    const res2 = await postTurn({
      tenantId: 'tenant-1',
      userId: 'user-1',
      sessionId: 'sess-genui-2',
      turnId: 'trn-genui-2',
      provider: 'cloud-proxy',
      model: 'test-v1',
      prompt: { text: '并发检查两个镜头' },
      delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', llmToken: 'tok', allowedDomains: ['storyboard'] },
    })
    assert.equal(res2.status, 200)
    const frames2 = await readNdjson(res2)
    const trSlow = frames2.find((f) => f.type === 'tool_result' && f.callId === 'call_slow_1')
    const trFast = frames2.find((f) => f.type === 'tool_result' && f.callId === 'call_fast_2')
    assert.deepEqual(trSlow?.presentation, { kind: 'asset_card', itemId: 'slow-item', badge: 'B-slow-item' })
    assert.deepEqual(trFast?.presentation, { kind: 'asset_card', itemId: 'fast-item', badge: 'B-fast-item' })

    // 3. Generic MCP _meta.dshControl: exact frame order and concludeTurn stops LLM after 1 call
    activeScenario = 'dsh-control-conclude'
    scenarioStep = 0
    const res3 = await postTurn({
      tenantId: 'tenant-1',
      userId: 'user-1',
      sessionId: 'sess-genui-3',
      turnId: 'trn-genui-3',
      provider: 'cloud-proxy',
      model: 'test-v1',
      prompt: { text: '发起修改提案' },
      delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', llmToken: 'tok', allowedDomains: ['storyboard'] },
    })
    assert.equal(res3.status, 200)
    const frames3 = await readNdjson(res3)
    assert.equal(proxyRequests.filter((r) => r.scenario === 'dsh-control-conclude').length, 1)

    const idxToolCall = frames3.findIndex((f) => f.type === 'tool_call' && f.callId === 'call_ctrl_1')
    const idxUiCmd1 = frames3.findIndex((f) => f.type === 'ui_command' && f.command === 'highlight_panel')
    const idxUiCmd2 = frames3.findIndex((f) => f.type === 'ui_command' && f.command === 'open_inspector')
    const idxApproval = frames3.findIndex((f) => f.type === 'approval_required')
    const idxToolResult = frames3.findIndex((f) => f.type === 'tool_result' && f.callId === 'call_ctrl_1')
    const idxTurnEnded = frames3.findIndex((f) => f.type === 'turn_ended')

    assert.ok(idxToolCall >= 0)
    assert.ok(idxToolCall < idxUiCmd1 && idxUiCmd1 < idxUiCmd2 && idxUiCmd2 < idxApproval)
    assert.ok(idxApproval < idxToolResult && idxToolResult < idxTurnEnded, JSON.stringify(frames3))
    assert.equal(frames3[idxUiCmd1].callId, 'call_ctrl_1')
    assert.equal(frames3[idxUiCmd1].name, 'mcp__scenemill__genui_propose')
    assert.deepEqual(frames3[idxUiCmd1].args, { panelId: 'p-42' })
    assert.equal(frames3[idxApproval].proposal.proposalId, 'prop_genui_1')
    assert.equal(frames3[idxTurnEnded].proposals.length, 1)
    assert.equal(frames3[idxTurnEnded].proposals[0].proposalId, 'prop_genui_1')

    // 4. Fail-closed: MCP isError: true blocks dshControl (no ui_command, no approval_required, LLM proceeds to step 2)
    activeScenario = 'dsh-control-error'
    scenarioStep = 0
    const res4 = await postTurn({
      tenantId: 'tenant-1',
      userId: 'user-1',
      sessionId: 'sess-genui-4',
      turnId: 'trn-genui-4',
      provider: 'cloud-proxy',
      model: 'test-v1',
      prompt: { text: '测试失败工具' },
      delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', llmToken: 'tok', allowedDomains: ['storyboard'] },
    })
    assert.equal(res4.status, 200)
    const frames4 = await readNdjson(res4)
    assert.equal(frames4.some((f) => f.type === 'ui_command'), false)
    assert.equal(frames4.some((f) => f.type === 'approval_required'), false)
    assert.equal(proxyRequests.filter((r) => r.scenario === 'dsh-control-error').length, 2)
    const text4 = frames4.filter((f) => f.type === 'text_delta').map((f) => f.delta).join('')
    assert.equal(text4, '检测到工具失败，已回退继续推理。')

    // 5. uiState valid injection (sorted JSON in LLM request + persisted user/message) & invalid -> 400 INVALID_UI_STATE
    const badUiStateRes = await postTurn({
      tenantId: 'tenant-1',
      userId: 'user-1',
      sessionId: 'sess-genui-bad-ui',
      prompt: { text: '坏状态' },
      uiState: ['not-an-object'],
    })
    assert.equal(badUiStateRes.status, 400)
    const badUiStateBody = await badUiStateRes.json()
    assert.equal(badUiStateBody.code, 'INVALID_UI_STATE')

    const hugeUiStateRes = await postTurn({
      tenantId: 'tenant-1',
      userId: 'user-1',
      sessionId: 'sess-genui-huge-ui',
      prompt: { text: '超大状态' },
      uiState: { dump: 'x'.repeat(9_000) },
    })
    assert.equal(hugeUiStateRes.status, 400)
    const hugeUiStateBody = await hugeUiStateRes.json()
    assert.equal(hugeUiStateBody.code, 'INVALID_UI_STATE')

    activeScenario = 'ui-state-check'
    scenarioStep = 0
    const res5 = await postTurn({
      tenantId: 'tenant-1',
      userId: 'user-1',
      sessionId: 'sess-genui-5',
      turnId: 'trn-genui-5',
      provider: 'cloud-proxy',
      model: 'test-v1',
      prompt: { text: '帮我看当前选中的分镜' },
      uiState: { zTab: 'storyboard', aPanelIds: ['p-1', 'p-2'] },
      delegatedAuth: { llmToken: 'tok' },
    })
    assert.equal(res5.status, 200)
    await readNdjson(res5)
    const uiStateReq = proxyRequests.find((r) => r.scenario === 'ui-state-check').body
    const userMsgText = uiStateReq.messages.find((m) => m.role === 'user')?.content
    assert.ok(userMsgText.includes('[当前环境上下文（系统自动同步，仅反映当前界面与工作区状态）]'), userMsgText)
    assert.ok(userMsgText.includes('- aPanelIds：p-1、p-2'), userMsgText)
    assert.ok(userMsgText.includes('- zTab：storyboard'), userMsgText)
    const persistedUserEv = gateway.sessions.get('sess-genui-5').events.find((e) => e.type === 'user/message')
    const persistedUserText = persistedUserEv?.data?.content?.find((b) => b.type === 'text')?.text || ''
    assert.ok(persistedUserText.includes('- aPanelIds：p-1、p-2'))
    assert.ok(persistedUserText.includes('- zTab：storyboard'))

    // 6. cloud-demo [mcp:...] end-to-end with Mock MCP tool and presentation sideband
    const res6 = await postTurn({
      tenantId: 'tenant-1',
      userId: 'user-1',
      sessionId: 'sess-genui-6',
      provider: 'cloud-demo',
      model: 'cloud-scripted-v1',
      prompt: { text: '[mcp:genui_inspect:{"itemId":"demo-99"}] 离线测试通用 MCP 钩子' },
      delegatedAuth: { mcpEndpoint: 'http://mock-cp.local/mcp', mcpToken: 'tok', allowedDomains: ['storyboard'] },
    })
    assert.equal(res6.status, 200)
    const frames6 = await readNdjson(res6)
    const tr6 = frames6.find((f) => f.type === 'tool_result' && f.name === 'mcp__scenemill__genui_inspect')
    assert.ok(tr6, JSON.stringify(frames6))
    assert.deepEqual(tr6.presentation, { kind: 'asset_card', itemId: 'demo-99', badge: 'B-demo-99' })
  } finally {
    await worker.drainAndClose()
    await ctx.fiber.dispose()
  }
})
