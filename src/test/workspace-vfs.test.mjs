import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatWorkspaceReminder,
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
  dispose()
  assert.equal(agentCtx.registered.size, 0)
})
