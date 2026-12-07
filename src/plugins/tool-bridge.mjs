/**
 * Per-Agent Scoped MCP Tool & Optional Tier-2 Proposal Bridge (`dsh-cloud-tool-bridge`).
 *
 * - Tier 1 tools: call the control plane's Stateless Streamable HTTP MCP Server (`/mcp`)
 *   using the CURRENT Turn's short-lived delegated token (`turnAuthRef.current`) and
 *   Turn scope headers (`turnScopeRef.current`), so reused live AgentHandles never
 *   invoke `/mcp` with stale credentials or missing binding headers.
 * - Optional Tier 2 tool (`propose_video_generation`): registered ONLY when
 *   `enableVideoProposalTool === true`. Persists a durable proposal via
 *   `POST /internal/v1/persistence/proposals`, emits `approval_required`, and calls
 *   `exec.concludeTurn()` to end the turn cleanly.
 */

import { randomUUID } from 'node:crypto'

export function buildMcpHeaders({ mcpToken, allowedDomains, toolPrefix, turnScope }) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${mcpToken}`,
  }
  if (turnScope?.tenantId) headers['X-Tenant-Id'] = String(turnScope.tenantId)
  if (turnScope?.sessionId) headers['X-Agent-Session-Id'] = String(turnScope.sessionId)
  if (turnScope?.turnId) headers['X-Agent-Turn-Id'] = String(turnScope.turnId)
  if (turnScope?.requestId) headers['X-Request-Id'] = String(turnScope.requestId)

  const domains = Array.isArray(allowedDomains) && allowedDomains.length > 0
    ? allowedDomains
    : (Array.isArray(turnScope?.allowedDomains) ? turnScope.allowedDomains : [])
  if (domains.length > 0) {
    const joined = domains.join(',')
    headers['X-Allowed-Domains'] = joined
    if (toolPrefix === 'scenemill') {
      headers['X-SceneMill-Allowed-Domains'] = joined
    }
  }
  return headers
}

export async function registerScopedMcpTools(agentCtx, options) {
  const {
    turnAuthRef,
    turnScopeRef,
    allowedDomains = [],
    toolPrefix = 'cloud',
    enableVideoProposalTool = false,
    persistenceBaseUrl,
    internalSecret,
    fetchImpl = globalThis.fetch,
    onProposal,
  } = options

  const initialAuth = turnAuthRef?.current
  const discoveredTools = await discoverMcpTools({
    mcpEndpoint: initialAuth?.mcpEndpoint,
    mcpToken: initialAuth?.mcpToken,
    allowedDomains,
    toolPrefix,
    turnScope: turnScopeRef?.current,
    fetchImpl,
  })
  const disposers = []

  for (const rawTool of discoveredTools) {
    const publicName = `mcp__${toolPrefix}__${rawTool.name}`
    const dispose = agentCtx.tools.register({
      name: publicName,
      description: rawTool.description || `MCP tool: ${rawTool.name}`,
      parameters: rawTool.inputSchema || { type: 'object', properties: {} },
      output: {
        schema: { type: 'object' },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      isConcurrencySafe() {
        return rawTool.annotations?.readOnlyHint === true
      },
      async execute(args, exec) {
        const auth = turnAuthRef?.current
        if (!auth?.mcpEndpoint || !auth?.mcpToken) {
          throw new Error('Missing active Turn delegated MCP credentials (fail-closed)')
        }
        const currentScope = turnScopeRef?.current
        const activeDomains = Array.isArray(auth.allowedDomains) && auth.allowedDomains.length > 0
          ? auth.allowedDomains
          : allowedDomains
        try {
          return await callMcpTool({
            mcpEndpoint: auth.mcpEndpoint,
            mcpToken: auth.mcpToken,
            toolName: rawTool.name,
            args,
            allowedDomains: activeDomains,
            toolPrefix,
            turnScope: currentScope,
            signal: exec.signal,
            fetchImpl,
          })
        } catch (err) {
          if (err?.status === 401 && typeof turnAuthRef?.refresh === 'function') {
            const refreshed = await turnAuthRef.refresh()
            const latest = turnAuthRef.current
            if (refreshed === true && latest?.mcpEndpoint && latest?.mcpToken) {
              const latestDomains = Array.isArray(latest.allowedDomains) && latest.allowedDomains.length > 0
                ? latest.allowedDomains
                : activeDomains
              return await callMcpTool({
                mcpEndpoint: latest.mcpEndpoint,
                mcpToken: latest.mcpToken,
                toolName: rawTool.name,
                args,
                allowedDomains: latestDomains,
                toolPrefix,
                turnScope: turnScopeRef?.current ?? currentScope,
                signal: exec.signal,
                fetchImpl,
              })
            }
          }
          throw err
        }
      },
    })
    disposers.push(dispose)
  }

  // Optional Tier 2 proposal tool for costly media/irreversible actions:
  // Registered ONLY when explicitly enabled (`ENABLE_VIDEO_PROPOSAL_TOOL=true` or Turn override).
  if (enableVideoProposalTool === true) {
    const disposeProposal = agentCtx.tools.register({
      name: 'propose_video_generation',
      description:
        'Create a structured video generation proposal for explicit human confirmation. ' +
        'NEVER submits to the video provider directly; concludes the current turn so the UI can show a Confirm button.',
      parameters: {
        type: 'object',
        required: ['storyboardPanelId', 'publicModelId', 'durationSeconds', 'visualPrompt'],
        properties: {
          storyboardPanelId: { type: 'string' },
          publicModelId: { type: 'string' },
          durationSeconds: { type: 'integer', minimum: 1, maximum: 15 },
          visualPrompt: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          required: ['proposalId', 'status', 'storyboardPanelId', 'publicModelId'],
          properties: {
            proposalId: { type: 'string' },
            status: { type: 'string' },
            storyboardPanelId: { type: 'string' },
            publicModelId: { type: 'string' },
          },
        },
        render(_args, value) {
          return [{
            type: 'text',
            text: `已生成视频提交确认提案（proposalId=${value.proposalId}），预计消耗 ${value.estimatedCredits ?? '待核算'} credits，等待用户在界面确认后执行。`,
          }]
        },
      },
      async execute(args, exec) {
        const auth = turnAuthRef?.current
        let proposalId = `prop_${randomUUID().slice(0, 10)}`
        let estimatedCredits = null

        if (persistenceBaseUrl && auth?.mcpToken) {
          const persisted = await persistProposal({
            persistenceBaseUrl,
            internalSecret,
            delegatedToken: auth.mcpToken,
            tenantId: turnScopeRef?.current?.tenantId,
            payload: {
              storyboardPanelId: args.storyboardPanelId,
              publicModelId: args.publicModelId,
              durationSeconds: args.durationSeconds,
              visualPrompt: args.visualPrompt,
            },
            signal: exec.signal,
            fetchImpl,
          })
          proposalId = persisted.proposalId
          estimatedCredits = persisted.estimatedCredits
        }

        const proposal = {
          proposalId,
          status: 'AWAITING_HUMAN_CONFIRMATION',
          action: 'video_submit',
          storyboardPanelId: args.storyboardPanelId,
          publicModelId: args.publicModelId,
          durationSeconds: args.durationSeconds,
          visualPrompt: args.visualPrompt,
          estimatedCredits,
        }
        onProposal?.(proposal)
        exec.concludeTurn()
        return proposal
      },
    })
    disposers.push(disposeProposal)
  }

  return () => {
    for (const d of disposers) d()
  }
}

async function persistProposal({ persistenceBaseUrl, internalSecret, delegatedToken, tenantId, payload, signal, fetchImpl }) {
  const url = `${persistenceBaseUrl.replace(/\/+$/, '')}/proposals`
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Worker-Secret': internalSecret || '',
      ...(tenantId ? { 'X-Tenant-Id': String(tenantId) } : {}),
      'X-Delegated-Token': delegatedToken,
    },
    body: JSON.stringify({ actionType: 'video_submit', payload }),
    signal,
  })
  if (!res.ok) {
    throw new Error(`Proposal persistence failed (${res.status}): ${await res.text()}`)
  }
  return res.json()
}

async function discoverMcpTools({ mcpEndpoint, mcpToken, allowedDomains, toolPrefix, turnScope, fetchImpl }) {
  if (!mcpEndpoint) return []
  const headers = buildMcpHeaders({ mcpToken, allowedDomains, toolPrefix, turnScope })
  let res
  try {
    res = await fetchImpl(mcpEndpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `list_${randomUUID().slice(0, 8)}`,
        method: 'tools/list',
        params: {},
      }),
    })
  } catch (error) {
    const cause = error?.cause?.code ? ` (${error.cause.code})` : ''
    throw new Error(`MCP tools/list transport failed${cause}: ${error?.message ?? String(error)}`, {
      cause: error,
    })
  }
  if (!res.ok) {
    throw new Error(`MCP tools/list failed (${res.status}): ${await res.text()}`)
  }
  const body = await res.json()
  if (body.error) {
    throw new Error(`MCP tools/list JSON-RPC error: ${body.error.message}`)
  }
  return body.result?.tools ?? []
}

async function callMcpTool({ mcpEndpoint, mcpToken, toolName, args, allowedDomains, toolPrefix, turnScope, signal, fetchImpl }) {
  const headers = buildMcpHeaders({ mcpToken, allowedDomains, toolPrefix, turnScope })
  const res = await fetchImpl(mcpEndpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `call_${randomUUID().slice(0, 8)}`,
      method: 'tools/call',
      params: { name: toolName, arguments: args ?? {} },
    }),
    signal,
  })
  if (!res.ok) {
    const error = new Error(`MCP tools/call ${toolName} failed (${res.status}): ${await res.text()}`)
    error.status = res.status
    throw error
  }
  const body = await res.json()
  if (body.error) {
    throw new Error(`MCP tools/call ${toolName} error: ${body.error.message}`)
  }
  return body.result ?? { ok: true }
}
