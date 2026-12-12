/**
 * Host-neutral Virtual Workspace VFS bridge (`dsh-cloud-workspace-vfs`).
 *
 * The control plane owns identity, tenancy and project access. This plugin only
 * exposes authorized read-only mounts plus writable `/workspace` and `/session`
 * operations to the model and forwards structured JSON to the control-plane
 * bridge. It never accepts shell commands.
 */

import { truncateToolText } from './budget-guard.mjs'

const DEFAULT_READABLE_ROOTS = ['/workspace', '/session', '/context', '/skills/platform']
const ALLOWED_READABLE_ROOTS = ['/workspace', '/session', '/context', '/skills', '/skills/platform', '/fork']
const WRITABLE_ROOTS = ['/workspace', '/session']
const STRICT_READ_ONLY_OPS = ['ls', 'stat', 'read', 'glob', 'grep']
const READ_ONLY_OPS = new Set(['ls', 'stat', 'read', 'glob', 'grep', 'savepoint', 'undo-preview'])

function underRoot(path, root) {
  return path === root || path.startsWith(root + '/')
}

/**
 * Resolve optional Turn-level `vfsConfig.readableRoots` against the fail-closed
 * safe allowlist. Unknown or malformed roots are ignored (or rejected when all
 * requested roots are invalid -> falls back to default).
 */
export function resolveReadableRoots(requestedRoots) {
  if (!Array.isArray(requestedRoots) || requestedRoots.length === 0) {
    return DEFAULT_READABLE_ROOTS
  }
  const filtered = []
  for (const raw of requestedRoots) {
    if (typeof raw !== 'string') continue
    const normalized = raw.trim().replace(/\/+$/, '')
    if (ALLOWED_READABLE_ROOTS.includes(normalized) && !filtered.includes(normalized)) {
      filtered.push(normalized)
    }
  }
  return filtered.length > 0 ? filtered : DEFAULT_READABLE_ROOTS
}

export function isSafeVfsPath(path, operation = 'read', readableRoots = DEFAULT_READABLE_ROOTS) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 512) return false
  if (path.includes('\\') || path.includes('\0')) return false
  if (path.split('/').some((segment) => segment === '..' || segment === '.')) return false
  const roots = READ_ONLY_OPS.has(operation) ? readableRoots : WRITABLE_ROOTS
  return roots.some((root) => underRoot(path, root))
}

export function isSafeVfsGlobPattern(pattern, readableRoots = DEFAULT_READABLE_ROOTS) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 512) return false
  if (!pattern.startsWith('/') || pattern.includes('\\') || pattern.includes('\0')) return false
  if (pattern.split('/').some((segment) => segment === '..' || segment === '.')) return false
  return pattern === '/**' || pattern.startsWith('/**/')
    || readableRoots.some((root) => underRoot(pattern, root))
}

export function readOnlyVfsOps(permissionMode, vfsConfig = null) {
  const mode = String(permissionMode ?? '').toLowerCase()
  if (mode === 'strict_read_only' || vfsConfig?.strictReadOnly === true) {
    return [...STRICT_READ_ONLY_OPS]
  }
  const all = [...READ_ONLY_OPS]
  if (mode === 'read_only') return all
  return [...all, 'write', 'edit', 'mkdir', 'mv', 'delete', 'undo-apply']
}

export function formatWorkspaceReminder(vfsEnabled, guidance = null, vfsConfig = null) {
  if (!vfsEnabled) return ''
  const reminderMode = String(vfsConfig?.reminderMode ?? 'standard').toLowerCase()
  if (reminderMode === 'none') return ''
  if (reminderMode === 'readonly_reasoning') {
    const roots = resolveReadableRoots(vfsConfig?.readableRoots ?? vfsConfig?.allowedRoots)
    return [
      '<virtual_workspace>',
      `Read-only virtual workspace roots available: ${roots.join(', ')}.`,
      'Use `vfs_ls`, `vfs_stat`, `vfs_read`, `vfs_glob`, and `vfs_grep` to inspect files on demand.',
      'Search with `vfs_grep(query, contextLines=2)` (like grep -C) to get surrounding lines in one call instead of a follow-up `vfs_read`; omit `contextLines` for single-line matches.',
      'Before reading a large file, call `vfs_stat` for `totalLines`, then `vfs_read(startLine, endLine)` a narrow slice; when a table of contents is present, check `/session/script-toc.md` first.',
      '</virtual_workspace>',
    ].join('\n')
  }
  const planPaths = Array.isArray(guidance?.planPaths) && guidance.planPaths.length > 0
    ? guidance.planPaths
    : ['/session/plan.md', '/session/progress.md']
  const offloadRoot = guidance?.offloadRoot || '/session/offload'
  return [
    '<virtual_workspace>',
    'Project truth is under `/context` (read-only). Long-lived drafts live under `/workspace`.',
    'Published platform skills live under `/skills/platform` (read-only).',
    `Session-private state lives under \`/session\` (read-only in READ_ONLY sessions). Keep the durable task checklist in ${planPaths.join(' and ')} and put oversized tool output under \`${offloadRoot}\`.`,
    'After a long pause, eviction, or context compaction, read `/session/plan.md` before continuing and resume from its checklist.',
    'When a long draft has been written to `/workspace`, retain its path and a short summary in conversation instead of repeating the full body.',
    'Search with `vfs_grep(query, contextLines=2)` (like grep -C) to get surrounding lines in one call instead of a follow-up `vfs_read`; omit `contextLines` for single-line matches.',
    'Before reading a large file, call `vfs_stat` for `totalLines`, then `vfs_read(startLine, endLine)` a narrow slice; a script table of contents, when present, is at `/session/script-toc.md`.',
    '</virtual_workspace>',
  ].join('\n')
}

export function registerWorkspaceVfsTools(agentCtx, options) {
  const {
    sessionId,
    turnScopeRef,
    turnAuthRef,
    turnBudgetRef,
    permissionMode,
    vfsConfig = null,
    vfsEnabled = true,
    internalSecret,
    fetchImpl = globalThis.fetch,
    onVfsCall,
  } = options
  if (!vfsEnabled) return () => {}

  const allowedOps = new Set(readOnlyVfsOps(permissionMode, vfsConfig))
  const readableRoots = resolveReadableRoots(vfsConfig?.readableRoots ?? vfsConfig?.allowedRoots)
  const baseUrl = () => {
    const url = String(turnScopeRef?.current?.vfsBaseUrl ?? '').replace(/\/+$/, '')
    if (!url) throw new Error('Control-plane vfsBaseUrl is not configured (fail-closed)')
    return url
  }

  const register = (name, description, parameters, operation, pathArgs) => {
    if (!allowedOps.has(operation)) return () => {}
    return agentCtx.tools.register({
      name,
      description,
      parameters,
      output: {
        schema: { type: 'object' },
        render(_args, value) {
          const prefix = `<vfs_result op="${operation}">\n`
          const suffix = '\n</vfs_result>'
          const maxChars = turnBudgetRef?.current?.maxToolResultChars
          const rawBody = JSON.stringify(value)
          const body = (Number.isInteger(maxChars) && maxChars > 0)
            ? truncateToolText(rawBody, Math.max(32, maxChars - prefix.length - suffix.length))
            : rawBody
          return [{ type: 'text', text: `${prefix}${body}${suffix}` }]
        },
      },
      isConcurrencySafe() { return operation === 'ls' || operation === 'stat' || operation === 'read' || operation === 'glob' || operation === 'grep' || operation === 'undo-preview' },
      async execute(args, exec) {
        for (const key of pathArgs) {
          if (!isSafeVfsPath(args[key], operation, readableRoots)) {
            throw new Error(`Invalid VFS path for ${key} (fail-closed)`)
          }
        }
        if (operation === 'grep' && args.path != null && !isSafeVfsPath(args.path, operation, readableRoots)) {
          throw new Error('Invalid VFS path for path (fail-closed)')
        }
        if (operation === 'glob' && !isSafeVfsGlobPattern(args.pattern, readableRoots)) {
          throw new Error('Invalid VFS glob pattern (fail-closed)')
        }
        onVfsCall?.(operation)
        const scope = turnScopeRef?.current
        const send = () => fetchImpl(
          `${baseUrl()}/sessions/${encodeURIComponent(sessionId)}/vfs/${operation}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Internal-Worker-Secret': internalSecret || '',
              ...(scope?.tenantId ? { 'X-Tenant-Id': scope.tenantId } : {}),
              ...(scope?.requestId ? { 'X-Request-Id': scope.requestId } : {}),
            },
            body: JSON.stringify({ ...args, tenantId: scope?.tenantId, userId: scope?.userId }),
            signal: exec?.signal,
          },
        )
        let res = await send()
        if (res.status === 401 && typeof turnAuthRef?.refresh === 'function') {
          if (await turnAuthRef.refresh() === true) {
            res = await send()
          }
        }
        if (!res.ok) {
          throw new Error(`vfs_${operation} failed (${res.status}): ${await res.text()}`)
        }
        const raw = await res.json()
        return raw?.data ?? raw
      },
    })
  }

  const disposers = [
    register('vfs_ls', 'List one authorized directory in the virtual workspace.', {
      type: 'object', required: ['path'], properties: { path: { type: 'string' }, limit: { type: 'integer' } },
    }, 'ls', ['path']),
    register('vfs_stat', 'Read metadata for one authorized VFS file or directory.', {
      type: 'object', required: ['path'], properties: { path: { type: 'string' } },
    }, 'stat', ['path']),
    register('vfs_read', 'Read a line slice from one authorized VFS file.', {
      type: 'object', required: ['path'], properties: {
        path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' },
      },
    }, 'read', ['path']),
    register('vfs_write', 'Create or replace one /workspace file using CAS expectedVersion when supplied.', {
      type: 'object', required: ['path', 'content'], properties: {
        path: { type: 'string' }, content: { type: 'string' },
        expectedVersion: { type: 'integer' }, createParents: { type: 'boolean' },
      },
    }, 'write', ['path']),
    register('vfs_edit', 'Replace exact text inside one /workspace file using CAS expectedVersion.', {
      type: 'object', required: ['path', 'oldText', 'newText'], properties: {
        path: { type: 'string' }, oldText: { type: 'string' },
        newText: { type: 'string' }, expectedVersion: { type: 'integer' },
      },
    }, 'edit', ['path']),
    register('vfs_mkdir', 'Create a directory under /workspace.', {
      type: 'object', required: ['path'], properties: {
        path: { type: 'string' }, createParents: { type: 'boolean' },
      },
    }, 'mkdir', ['path']),
    register('vfs_mv', 'Move or rename a file or directory within /workspace.', {
      type: 'object', required: ['fromPath', 'toPath'], properties: {
        fromPath: { type: 'string' }, toPath: { type: 'string' },
      },
    }, 'mv', ['fromPath', 'toPath']),
    register('vfs_delete', 'Soft-delete a file or directory under /workspace.', {
      type: 'object', required: ['path'], properties: {
        path: { type: 'string' }, recursive: { type: 'boolean' },
      },
    }, 'delete', ['path']),
    register('vfs_glob', 'Glob authorized VFS files with a safe pattern.', {
      type: 'object', required: ['pattern'], properties: {
        pattern: { type: 'string' }, limit: { type: 'integer' },
      },
    }, 'glob', []),
    register('vfs_grep', 'Search text across authorized VFS mounts or one subtree.', {
      type: 'object', required: ['query'], properties: {
        query: { type: 'string' }, path: { type: 'string' },
        regex: { type: 'boolean' }, ignoreCase: { type: 'boolean' }, limit: { type: 'integer' },
        contextLines: {
          type: 'integer', minimum: 0, maximum: 5,
          // 不声明 default：旧调用不传该键时控制面必须保持原 VfsGrepResult wire（向后兼容红线）。
          // 模型想省一轮 vfs_read 就显式传 2。
          description: 'Number of surrounding lines before and after each match (like grep -C). Max 5; pass 2 to get context, omit for single-line matches.',
        },
      },
    }, 'grep', []),
    register('vfs_savepoint', 'Create a named savepoint in the project workspace.', {
      type: 'object', required: ['name'], properties: { name: { type: 'string' } },
    }, 'savepoint', []),
    register('vfs_undo_preview', 'Preview a savepoint undo and all CAS conflicts.', {
      type: 'object', required: ['savepointId'], properties: { savepointId: { type: 'string' } },
    }, 'undo-preview', []),
    register('vfs_undo_apply', 'Apply a savepoint undo; refuse when concurrent actor modifications exist unless force=true.', {
      type: 'object', required: ['savepointId'], properties: {
        savepointId: { type: 'string' }, force: { type: 'boolean' },
      },
    }, 'undo-apply', []),
  ]
  return () => disposers.forEach((dispose) => dispose())
}
