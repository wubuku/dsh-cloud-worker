/**
 * Per-Agent Scoped MCP Tool & Optional Tier-2 Proposal Bridge (`dsh-cloud-tool-bridge`).
 *
 * - Tier 1 tools: call the control plane's Stateless Streamable HTTP MCP Server (`/mcp`)
 *   using the CURRENT Turn's short-lived delegated token (`turnAuthRef.current`) and
 *   Turn scope headers (`turnScopeRef.current`), so reused live AgentHandles never
 *   invoke `/mcp` with stale credentials or missing binding headers.
 * - Generative UI sideband (`_meta.dshPresentation` / `_meta.presentation` / `_meta.dshControl`):
 *   - Presentation payloads are sanitized (<= 16 KiB, no inline > 2 KiB base64 data URIs),
 *     stripped from model-facing text, and persisted via DSH's native `output.presentationMeta`
 *     so live streaming and session replay stay identical and parallel-safe.
 *   - `_meta.dshControl` (`uiCommands`, `proposal`, `concludeTurn`) is processed ONLY when
 *     `rawResult.isError !== true` (fail-closed).
 * - Optional Tier 2 tool (`propose_video_generation`): registered ONLY when
 *   `enableVideoProposalTool === true`. Persists a durable proposal via
 *   `POST /internal/v1/persistence/proposals`, emits `approval_required`, and calls
 *   `exec.concludeTurn()` to end the turn cleanly.
 */

import { randomUUID } from 'node:crypto'

export const MAX_PRESENTATION_BYTES = 16_384
export const MAX_INLINE_DATA_URI_CHARS = 2_048
export const MAX_UI_COMMANDS = 8
export const MAX_UI_COMMANDS_BYTES = 4_096
export const MAX_UI_COMMAND_NAME_CHARS = 128

const INLINE_BASE64_DATA_URI_RE = /^data:[^;]+;base64,/i

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function containsOversizedInlineDataUri(value, seen = new Set()) {
  if (typeof value === 'string') {
    return value.length > MAX_INLINE_DATA_URI_CHARS && INLINE_BASE64_DATA_URI_RE.test(value)
  }
  if (value === null || typeof value !== 'object') return false
  if (seen.has(value)) return true
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsOversizedInlineDataUri(item, seen)) return true
    }
    return false
  }
  if (!isPlainObject(value)) return true
  for (const v of Object.values(value)) {
    if (containsOversizedInlineDataUri(v, seen)) return true
  }
  return false
}

/**
 * Validate and bound an optional MCP `_meta.dshPresentation` / `_meta.presentation` payload.
 * Returns:
 * - `null` when absent (required by DSH `output.presentationMeta` lossless-JSON contract)
 * - `{ presentation }` when valid and within `maxBytes`
 * - `{ presentationTruncated: true }` when oversized, non-JSON, or containing large inline data URIs
 */
export function sanitizePresentationPayload(rawValue, maxBytes = MAX_PRESENTATION_BYTES) {
  if (rawValue === undefined || rawValue === null) return null
  if (!Array.isArray(rawValue) && !isPlainObject(rawValue)) {
    return { presentationTruncated: true }
  }
  if (containsOversizedInlineDataUri(rawValue)) {
    return { presentationTruncated: true }
  }
  let serialized
  try {
    serialized = JSON.stringify(rawValue)
  } catch {
    return { presentationTruncated: true }
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    return { presentationTruncated: true }
  }
  return { presentation: JSON.parse(serialized) }
}

/**
 * Validate and bound optional `_meta.dshControl.uiCommands`.
 */
export function sanitizeUiCommands(
  rawCommands,
  { maxCount = MAX_UI_COMMANDS, maxBytes = MAX_UI_COMMANDS_BYTES } = {},
) {
  if (!Array.isArray(rawCommands) || rawCommands.length === 0) return []
  const accepted = []
  let usedBytes = 2 // account for enclosing JSON array `[]`
  for (const item of rawCommands) {
    if (accepted.length >= maxCount) break
    if (!isPlainObject(item)) continue
    if (typeof item.command !== 'string') continue
    const command = item.command.trim()
    if (command.length === 0 || command.length > MAX_UI_COMMAND_NAME_CHARS) continue
    if (item.args !== undefined && !isPlainObject(item.args)) continue

    let normalizedArgs
    if (item.args !== undefined) {
      try {
        normalizedArgs = JSON.parse(JSON.stringify(item.args))
      } catch {
        continue
      }
      if (!isPlainObject(normalizedArgs)) continue
    }

    const entry = normalizedArgs !== undefined ? { command, args: normalizedArgs } : { command }
    let entryBytes
    try {
      entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + (accepted.length > 0 ? 1 : 0)
    } catch {
      continue
    }
    if (usedBytes + entryBytes > maxBytes) break
    usedBytes += entryBytes
    accepted.push(entry)
  }
  return accepted
}

/**
 * Extract Generative UI sideband metadata from an MCP `tools/call` result while
 * returning a clean `modelResult` with `_meta.dshPresentation`, `_meta.presentation`,
 * and `_meta.dshControl` stripped so model context stays uncluttered.
 */
export function extractMcpSideband(rawResult) {
  if (!isPlainObject(rawResult)) {
    return {
      modelResult: rawResult,
      presentationMeta: null,
      uiCommands: [],
      control: null,
    }
  }

  const rawMeta = isPlainObject(rawResult._meta) ? rawResult._meta : null
  if (!rawMeta) {
    return {
      modelResult: rawResult,
      presentationMeta: null,
      uiCommands: [],
      control: null,
    }
  }

  const hasDshPres = Object.hasOwn(rawMeta, 'dshPresentation')
  const hasPres = Object.hasOwn(rawMeta, 'presentation')
  const hasControl = Object.hasOwn(rawMeta, 'dshControl')
  if (!hasDshPres && !hasPres && !hasControl) {
    return {
      modelResult: rawResult,
      presentationMeta: null,
      uiCommands: [],
      control: null,
    }
  }

  const rawPresentation = hasDshPres ? rawMeta.dshPresentation : rawMeta.presentation
  const presentationMeta = sanitizePresentationPayload(rawPresentation)

  // Fail-closed: never emit UI commands, proposals, or turn conclusions when MCP reports isError === true.
  let uiCommands = []
  let control = null
  if (rawResult.isError !== true && isPlainObject(rawMeta.dshControl)) {
    const rawCtrl = rawMeta.dshControl
    uiCommands = sanitizeUiCommands(rawCtrl.uiCommands)
    const concludeTurn = rawCtrl.concludeTurn === true
    let proposal = null
    if (isPlainObject(rawCtrl.proposal) && Object.keys(rawCtrl.proposal).length > 0) {
      try {
        proposal = JSON.parse(JSON.stringify(rawCtrl.proposal))
      } catch {
        proposal = null
      }
    }
    if (concludeTurn || proposal) {
      control = { concludeTurn, proposal }
    }
  }

  const cleanedMeta = { ...rawMeta }
  delete cleanedMeta.dshPresentation
  delete cleanedMeta.presentation
  delete cleanedMeta.dshControl

  const modelResult = { ...rawResult }
  if (Object.keys(cleanedMeta).length > 0) {
    modelResult._meta = cleanedMeta
  } else {
    delete modelResult._meta
  }

  return {
    modelResult,
    presentationMeta,
    uiCommands,
    control,
  }
}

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
    onUiCommand,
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
          return [{ type: 'text', text: JSON.stringify(value.modelResult) }]
        },
        presentationMeta(_args, value) {
          return value.presentationMeta ?? null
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

        let rawResult
        try {
          rawResult = await callMcpTool({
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
              rawResult = await callMcpTool({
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
            } else {
              throw err
            }
          } else {
            throw err
          }
        }

        const sideband = extractMcpSideband(rawResult)
        const callId = exec?.callId != null ? String(exec.callId) : ''
        if (sideband.uiCommands.length > 0) {
          for (const cmd of sideband.uiCommands) {
            onUiCommand?.({
              callId,
              name: publicName,
              command: cmd.command,
              ...(cmd.args !== undefined ? { args: cmd.args } : {}),
            })
          }
        }
        if (sideband.control?.proposal) {
          onProposal?.(sideband.control.proposal)
        }
        if (sideband.control?.concludeTurn === true) {
          exec.concludeTurn()
        }
        return {
          modelResult: sideband.modelResult,
          presentationMeta: sideband.presentationMeta,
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
