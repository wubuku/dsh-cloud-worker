# `cloud-demo` deterministic test hooks

`cloud-demo` is an offline adapter used for protocol and acceptance tests. It
never calls an upstream LLM provider. Production turns continue to use
`cloud-proxy`.

## Deterministic MCP dispatch

The adapter recognizes a bracketed directive in the last user message:

```text
[autocut:<workspace|compile|start>:<targetId>[:<skillSlug>]]
```

It emits one deterministic MCP tool call using the configured `MCP_TOOL_PREFIX`
(formatted as `mcp__<prefix>__<toolName>`), allowing control-plane integration
tests to verify MCP tool discovery, invocation, and idempotency keys without a
live model.

## Read-only Skill dispatch

- `[skill:<slug>]` → `load_skill`
- `[skill-resource:<slug>:<relativePath>]` → `read_skill_resource`

Both tools are authorized only from `availableSkills` in the current Turn.

## Session-private VFS resume dispatch

- `[vfs-plan:<token>]` → `vfs_write` of `/session/plan.md` with the token
- `[vfs-read-plan]` → `vfs_read` of `/session/plan.md`

These hooks prove that a long-running plan survives a later Turn without
crossing into project-public `/workspace` state.

## Credential behavior with static `LLM_PROXY_BASE_URL`

When only `LLM_PROXY_BASE_URL` is configured, `cloud-proxy` still receives
turn-scoped `X-Tenant-Id` / `X-User-Id` credentials just like the per-turn
`delegatedAuth.llmProxyUrl` path.
