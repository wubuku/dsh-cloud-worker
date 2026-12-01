import test from 'node:test'
import assert from 'node:assert/strict'
import { formatAvailableSkillsReminder, registerReadOnlySkillTools } from '../plugins/skill-bridge.mjs'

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

test('formatAvailableSkillsReminder emits compact XML catalog and ignores invalid slugs', () => {
  const reminder = formatAvailableSkillsReminder([
    {
      slug: 'episode-auto-cut-drama',
      version: '1.0.0',
      description: '短剧集级智能剪辑导演',
      whenToUse: '整理剪辑批注时使用',
      resources: ['references/rhythm-rules.md'],
    },
    { slug: '../bad-slug', description: 'should be ignored' },
  ])
  assert.match(reminder, /<available_skills>/)
  assert.match(reminder, /episode-auto-cut-drama@1\.0\.0/)
  assert.match(reminder, /references\/rhythm-rules\.md/)
  assert.doesNotMatch(reminder, /bad-slug/)
})

test('registerReadOnlySkillTools enforces authorization and path traversal fail-closed', async () => {
  const agentCtx = createFakeAgentCtx()
  const calls = []
  const mockFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    if (url.endsWith('/resource')) {
      return new Response(JSON.stringify({ data: { slug: 'episode-auto-cut-drama', path: 'references/rhythm-rules.md', content: '# 节奏规范' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: { slug: 'episode-auto-cut-drama', version: '1.0.0', body: '# 正文' } }), { status: 200 })
  }

  const dispose = registerReadOnlySkillTools(agentCtx, {
    sessionId: 'ags_1',
    turnScopeRef: { current: { tenantId: 't1', userId: 'u1', skillsBaseUrl: 'http://cp.local/internal/agent' } },
    turnSkillsRef: {
      current: [{ slug: 'episode-auto-cut-drama', version: '1.0.0', resources: ['references/rhythm-rules.md'] }],
    },
    internalSecret: 'sec',
    fetchImpl: mockFetch,
  })

  const loadSkill = agentCtx.registered.get('load_skill')
  const readResource = agentCtx.registered.get('read_skill_resource')

  const loaded = await loadSkill.execute({ name: 'episode-auto-cut-drama' }, {})
  assert.equal(loaded.body, '# 正文')

  const res = await readResource.execute({ name: 'episode-auto-cut-drama', path: 'references/rhythm-rules.md' }, {})
  assert.equal(res.content, '# 节奏规范')
  assert.equal(calls.length, 2)

  await assert.rejects(
    () => loadSkill.execute({ name: 'not-installed' }, {}),
    /not authorized/,
  )
  await assert.rejects(
    () => readResource.execute({ name: 'episode-auto-cut-drama', path: '../secret.txt' }, {}),
    /Invalid skill resource path/,
  )
  await assert.rejects(
    () => readResource.execute({ name: 'episode-auto-cut-drama', path: 'references/undeclared.md' }, {}),
    /not declared/,
  )
  assert.equal(calls.length, 2, 'rejected calls must never reach control plane')

  dispose()
  assert.equal(agentCtx.registered.size, 0)
})
