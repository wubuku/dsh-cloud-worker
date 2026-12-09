# `cloud-demo` deterministic test hooks

`cloud-demo` is an offline adapter used for protocol and acceptance tests. It
never calls an upstream LLM provider. Production turns continue to use
`cloud-proxy`.

## Deterministic MCP dispatch

The adapter recognizes bracketed directives in the last user message:

```text
[mcp:<rawToolName>[:<jsonArgs>]]
[autocut:<workspace|compile|start>:<targetId>[:<skillSlug>]]
```

It emits one deterministic MCP tool call using the configured `MCP_TOOL_PREFIX`
(formatted as `mcp__<prefix>__<rawToolName>`), allowing control-plane integration
tests to verify MCP tool discovery, invocation, Generative UI sideband payloads
(`presentation`, `ui_command`, `approval_required`), and idempotency keys without
a live model. `[mcp:...]` can be combined with `[reasoning:...]` in the same prompt.

## Read-only Skill dispatch

- `[skill:<slug>]` → `load_skill`
- `[skill-resource:<slug>:<relativePath>]` → `read_skill_resource`

Both tools are authorized only from `availableSkills` in the current Turn.

## Session-private VFS resume dispatch

- `[vfs-plan:<token>]` → `vfs_write` of `/session/plan.md` with the token
- `[vfs-read-plan]` → `vfs_read` of `/session/plan.md`

These hooks prove that a long-running plan survives a later Turn without
crossing into project-public `/workspace` state.

## Reasoning stream dispatch

- `[reasoning]` → emits chunked `reasoning_delta` frames with default reasoning text before continuing to tool-call or text output
- `[reasoning:<custom text>]` → emits chunked `reasoning_delta` frames with the specified custom reasoning text

This hook allows control planes to verify end-to-end reasoning streaming and block ordering without a live provider.

## Credential behavior with static `LLM_PROXY_BASE_URL`

When only `LLM_PROXY_BASE_URL` is configured, `cloud-proxy` still receives
turn-scoped `X-Tenant-Id` / `X-User-Id` credentials just like the per-turn
`delegatedAuth.llmProxyUrl` path.
