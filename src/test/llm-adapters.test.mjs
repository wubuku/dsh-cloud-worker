import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureRuntimeLinks } from '../../scripts/link-runtime.mjs'
import { ScriptedDemoLlmAdapter } from '../plugins/llm-adapters.mjs'
import { OpenAiCompatibleProxyLlmAdapter } from '../plugins/llm-adapters.mjs'

ensureRuntimeLinks()

async function firstToolCall(adapter, messages) {
  let toolBlock
  for await (const chunk of adapter.stream({ messages })) {
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') toolBlock = chunk.block
    if (chunk.type === 'usage') {
      return { toolBlock, usage: chunk.usage }
    }
  }
  return { toolBlock, usage: undefined }
}

async function finalText(adapter, messages) {
  let text = ''
  let usage
  for await (const chunk of adapter.stream({ messages })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'usage') usage = chunk.usage
  }
  return { text, usage }
}

test('deterministic journeys drive anti-drift, narrow context edit, and layered skills', async () => {
  const adapter = new ScriptedDemoLlmAdapter()
  const user = (text) => ({
    role: 'user',
    content: [{ type: 'text', text }],
  })
  const tool = (text) => ({
    role: 'tool',
    content: [{ type: 'text', text }],
  })

  const antiDrift = await firstToolCall(adapter, [
    user('[anti-drift:vfs-e2e:round=1] 更新五集设定圣经'),
    user('[anti-drift:vfs-e2e:round=20] 更新五集设定圣经'),
  ])
  assert.equal(antiDrift.toolBlock.name, 'vfs_write')
  assert.equal(JSON.parse(antiDrift.toolBlock.arguments).path, '/workspace/anti-drift/bible.md')
  assert.match(JSON.parse(antiDrift.toolBlock.arguments).content, /round: 20/)
  assert.equal(antiDrift.usage.totalTokens, 104)

  const grep = await firstToolCall(adapter, [
    user('[context-journey:保险柜密码] 只找相关上下文并改草稿'),
  ])
  assert.equal(grep.toolBlock.name, 'vfs_grep')
  assert.equal(JSON.parse(grep.toolBlock.arguments).path, '/context')

  const slice = await firstToolCall(adapter, [
    user('[context-journey:保险柜密码] 只找相关上下文并改草稿'),
    tool('{"query":"保险柜密码","matches":[{"path":"/context/episodes/ep04/outline.md","lineNumber":18,"lineContent":"保险柜密码"}],"truncated":false}'),
  ])
  assert.equal(slice.toolBlock.name, 'vfs_read')
  const sliceArgs = JSON.parse(slice.toolBlock.arguments)
  assert.equal(sliceArgs.path, '/context/episodes/ep04/outline.md')
  assert.equal(sliceArgs.startLine, 17)
  assert.equal(sliceArgs.endLine, 19)

  const edit = await firstToolCall(adapter, [
    user('[context-journey:保险柜密码] 只找相关上下文并改草稿'),
    tool('{"path":"/context/episodes/ep04/outline.md","content":"上下文","version":1,"startLine":17,"endLine":19,"totalLines":24,"truncated":false}'),
  ])
  assert.equal(edit.toolBlock.name, 'vfs_edit')
  const editArgs = JSON.parse(edit.toolBlock.arguments)
  assert.equal(editArgs.path, '/workspace/context-journey.md')
  assert.equal(editArgs.oldText, 'DRAFT_OLD')
  assert.match(editArgs.newText, /保险柜密码 <- \/context\/episodes\/ep04\/outline\.md/)

  const completion = await finalText(adapter, [
    user('[context-journey:保险柜密码] 只找相关上下文并改草稿'),
    tool('{"path":"/workspace/context-journey.md","previousVersion":1,"newVersion":2,"replacements":1}'),
  ])
  assert.match(completion.text, /CONTEXT_RESULT query=保险柜密码/)
  assert.match(completion.text, /narrowContextTokens=60 wholeContextTokens=1200/)

  const platformRead = await firstToolCall(adapter, [
    user('[skills-journey:vfs-hot-skill] 分层检索技能'),
  ])
  assert.equal(platformRead.toolBlock.name, 'vfs_read')
  assert.equal(JSON.parse(platformRead.toolBlock.arguments).path, '/skills/platform/vfs-hot-skill/SKILL.md')

  const projectGlob = await firstToolCall(adapter, [
    user('[skills-journey:vfs-hot-skill] 分层检索技能'),
    tool('{"path":"/skills/platform/vfs-hot-skill/SKILL.md","content":"技能","startLine":1,"endLine":1,"totalLines":1}'),
  ])
  assert.equal(projectGlob.toolBlock.name, 'vfs_glob')
  assert.equal(JSON.parse(projectGlob.toolBlock.arguments).pattern, '/workspace/.skills/**')

  const projectRead = await firstToolCall(adapter, [
    user('[skills-journey:vfs-hot-skill] 分层检索技能'),
    tool('{"path":"/workspace/.skills/**","entries":[{"path":"/workspace/.skills/vfs-hot-skill.md","name":"vfs-hot-skill.md","type":"FILE"}]}'),
  ])
  assert.equal(projectRead.toolBlock.name, 'vfs_read')
  assert.equal(JSON.parse(projectRead.toolBlock.arguments).path, '/workspace/.skills/vfs-hot-skill.md')

  const layered = await finalText(adapter, [
    user('[skills-journey:vfs-hot-skill] 分层检索技能'),
    tool('{"path":"/workspace/.skills/vfs-hot-skill.md","content":"项目技能","totalLines":1}'),
  ])
  assert.match(layered.text, /SKILLS_LAYERED slug=vfs-hot-skill platformRead=true/)
})

test('proxy adapter forwards session and turn callback binding headers', async () => {
  const credentials = new Map()
  const adapter = new OpenAiCompatibleProxyLlmAdapter({
    proxyBaseUrl: 'https://proxy.invalid',
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers['X-Agent-Session-Id'], 'ags_binding')
      assert.equal(init.headers['X-Agent-Turn-Id'], 'trn_binding')
      credentials.set('seen', true)
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
    turnCredentials: credentials,
  })
  credentials.set('ags_binding', {
    llmProxyUrl: 'https://proxy.invalid',
    tenantId: 'tenant-a',
    userId: 'user-a',
    sessionId: 'ags_binding',
    turnId: 'trn_binding',
  })
  const messages = [{ role: 'user', content: [{ type: 'text', text: '回复 OK' }] }]
  for await (const _chunk of adapter.stream({ sessionId: 'ags_binding', model: 'm', messages })) {
    // Drain the stream; assertions run inside fetch.
  }
  assert.equal(credentials.get('seen'), true)
})
