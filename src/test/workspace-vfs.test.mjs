import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatWorkspaceReminder,
  isSafeVfsGlobPattern,
  isSafeVfsPath,
  readOnlyVfsOps,
  registerWorkspaceVfsTools,
} from '../plugins/workspace-vfs.mjs'

function createFakeAgentCtx() {
  const registered = new Map()
  return {
    registered,
    tools: {
      register(def) {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    },
  }
}

test('workspace path and read-only tool subset fail closed', () => {
  assert.equal(isSafeVfsPath('/workspace/a.md'), true)
  assert.equal(isSafeVfsPath('/context/a.md'), true)
  assert.equal(isSafeVfsPath('/context/a.md', 'write'), false)
  assert.equal(isSafeVfsPath('/skills/platform/a.md'), true)
  assert.equal(isSafeVfsPath('/skills/platform/a.md', 'edit'), false)
  assert.equal(isSafeVfsPath('/workspace/../secret'), false)
  assert.equal(isSafeVfsPath('/workspace\\secret'), false)
  assert.deepEqual(readOnlyVfsOps('READ_ONLY'), [
    'ls', 'stat', 'read', 'glob', 'grep', 'savepoint', 'undo-preview',
  ])
  assert.match(formatWorkspaceReminder(true), /retain its path/)
  assert.match(formatWorkspaceReminder(true), /\/session\/plan\.md/)
  assert.match(formatWorkspaceReminder(true), /\/session\/offload/)
  assert.match(formatWorkspaceReminder(true, {
    planPaths: ['/session/custom-plan.md'],
    offloadRoot: '/session/custom-offload',
  }), /custom-plan\.md/)
  assert.equal(formatWorkspaceReminder(false), '')
})

test('vfs_grep exposes optional contextLines and reminder teaches grep -C usage', () => {
  const agentCtx = createFakeAgentCtx()
  registerWorkspaceVfsTools(agentCtx, {
    sessionId: 'ags_toc',
    turnScopeRef: { current: { tenantId: 't1', userId: 'u1', vfsBaseUrl: 'http://cp.local/x' } },
    permissionMode: 'READ_ONLY',
    internalSecret: 'sec',
    fetchImpl: async () => new Response(JSON.stringify({ data: {} }), { status: 200 }),
  })
  const grep = agentCtx.registered.get('vfs_grep')
  const prop = grep.parameters.properties.contextLines
  assert.equal(prop.type, 'integer')
  assert.equal(prop.minimum, 0)
  assert.equal(prop.maximum, 5)
  // 不声明 default：旧调用不传该键时控制面必须保持原 wire（向后兼容红线）。
  assert.equal('default' in prop, false)
  assert.match(prop.description, /like grep -C/)
  // contextLines 不是必填
  assert.equal(grep.parameters.required.includes('contextLines'), false)

  const reminder = formatWorkspaceReminder(true)
  assert.match(reminder, /vfs_grep\(query, contextLines=2\)/)
  assert.match(reminder, /like grep -C/)
  assert.match(reminder, /vfs_stat.*totalLines/)
  assert.match(reminder, /\/session\/script-toc\.md/)
})

test('vfs_grep forwards contextLines when given and omits it for legacy calls', async () => {
  const agentCtx = createFakeAgentCtx()
  const bodies = []
  registerWorkspaceVfsTools(agentCtx, {
    sessionId: 'ags_ctx',
    turnScopeRef: { current: { tenantId: 't1', userId: 'u1', vfsBaseUrl: 'http://cp.local/x' } },
    permissionMode: 'READ_ONLY',
    internalSecret: 'sec',
    fetchImpl: async (url, init) => {
      bodies.push(JSON.parse(init.body))
      return new Response(JSON.stringify({ data: { matches: [] } }), { status: 200 })
    },
  })
  const grep = agentCtx.registered.get('vfs_grep')
  await grep.execute({ query: '茶馆', path: '/session', contextLines: 2 }, {})
  await grep.execute({ query: '茶馆', path: '/session' }, {})
  assert.equal(bodies[0].contextLines, 2)
  // 旧调用：body 里根本没有该键，控制面据此保持原 VfsGrepResult wire。
  assert.equal('contextLines' in bodies[1], false)
  assert.equal('context_lines' in bodies[1], false)
})

test('workspace plugin sends structured VFS calls and hides write tools in read-only mode', async () => {
  const agentCtx = createFakeAgentCtx()
  const calls = []
  const dispose = registerWorkspaceVfsTools(agentCtx, {
    sessionId: 'ags_1',
    turnScopeRef: { current: {
      tenantId: 't1', userId: 'u1',
      vfsBaseUrl: 'http://cp.local/internal/agent/dsh',
    } },
    permissionMode: 'READ_ONLY',
    internalSecret: 'sec',
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ data: { entries: [] } }), { status: 200 })
    },
  })

  assert.equal(agentCtx.registered.has('vfs_write'), false)
  assert.equal(agentCtx.registered.has('vfs_read'), true)
  const read = await agentCtx.registered.get('vfs_read').execute(
    { path: '/workspace/a.md', startLine: 1, endLine: 20 }, {})
  assert.deepEqual(read, { entries: [] })
  assert.match(calls[0].url, /\/sessions\/ags_1\/vfs\/read$/)
  assert.equal(calls[0].init.headers['X-Tenant-Id'], 't1')

  await agentCtx.registered.get('vfs_read').execute({ path: '/context/a.md' }, {})
  assert.equal(calls[1].init.body.includes('/context/a.md'), true)
  await agentCtx.registered.get('vfs_read').execute({ path: '/skills/platform/skill.md' }, {})
  assert.equal(calls[2].init.body.includes('/skills/platform/skill.md'), true)
  await assert.rejects(
    () => agentCtx.registered.get('vfs_read').execute({ path: '/session/../secret' }, {}),
    /Invalid VFS path/,
  )
  assert.equal(isSafeVfsPath('/session/plan.md'), true)
  await assert.rejects(
    () => agentCtx.registered.get('vfs_grep').execute({ query: 'x', path: '/workspace/../secret' }, {}),
    /Invalid VFS path/,
  )
  assert.equal(isSafeVfsGlobPattern('/session/**/*.md'), true)
  assert.equal(isSafeVfsGlobPattern('/session/../workspace/**'), false)
  assert.equal(isSafeVfsGlobPattern('../workspace/**'), false)
  assert.equal(isSafeVfsGlobPattern('/session\\secret/**'), false)
  assert.equal(isSafeVfsGlobPattern('/session/./**'), false)
  assert.equal(isSafeVfsGlobPattern('/session/\u0000/**'), false)
  assert.equal(isSafeVfsGlobPattern('session/**'), false)
  await assert.rejects(
    () => agentCtx.registered.get('vfs_glob').execute({ pattern: '/session/./**' }, {}),
    /Invalid VFS glob pattern/,
  )
  await assert.rejects(
    () => agentCtx.registered.get('vfs_glob').execute({ pattern: 'session/**' }, {}),
    /Invalid VFS glob pattern/,
  )
  await assert.rejects(
    () => agentCtx.registered.get('vfs_glob').execute({ pattern: '/session/../workspace/**' }, {}),
    /Invalid VFS glob pattern/,
  )
  dispose()
  assert.equal(agentCtx.registered.size, 0)
})
