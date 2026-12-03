# `cloud-demo` deterministic test hooks

`cloud-demo` is an offline adapter used for protocol and acceptance tests. It
never calls a provider. Production turns continue to use `cloud-proxy`.

## Auto-Cut MCP dispatch

The adapter recognizes this tag in the last user message:

```text
[autocut:<workspace|compile|start>:<episodeId>[:<skillSlug>]]
```

It emits one normative MCP tool call:

| action | MCP tool |
|---|---|
| `workspace` | `mcp__scenemill__scenemill_episode_auto_cut_workspace_get` |
| `compile` | `mcp__scenemill__scenemill_episode_auto_cut_compile` |
| `start` | `mcp__scenemill__scenemill_episode_auto_cut_start` |

`compile` and `start` include a generated `idempotencyKey`; the default
`skillSlug` is `episode-auto-cut-drama`. `start` requests `DIRECT_RENDER`.

## Read-only Skill dispatch

- `[skill:<slug>]` → `load_skill`
- `[skill-resource:<slug>:<relativePath>]` → `read_skill_resource`

Both tools are authorized only from `availableSkills` in the current Turn.

## Session-private VFS resume dispatch

- `[vfs-plan:<token>]` → `vfs_write` of `/session/plan.md` with the token
- `[vfs-read-plan]` → `vfs_read` of `/session/plan.md`

These hooks prove that a long-running plan survives a later Turn without
crossing into project-public `/workspace` state.

## v0.1.2 credential behavior

When only `LLM_PROXY_BASE_URL` is configured, `cloud-proxy` now receives
turn-scoped `X-Tenant-Id` / `X-User-Id` credentials just like the per-turn
`delegatedAuth.llmProxyUrl` path.
