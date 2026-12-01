/**
 * Read-Only Cloud Skill Progressive-Disclosure Bridge (`dsh-cloud-skill-bridge`).
 *
 * Aligns with the control-plane bundled JAR Skill architecture:
 * - Turn payload carries ONLY lightweight summaries (`availableSkills[]`) — never
 *   full SKILL.md bodies — so multi-skill sessions do not bloat context windows.
 * - Exposes two read-only tools to the model:
 *     1. `load_skill({ name })` -> fetches SKILL.md body on demand from control plane
 *     2. `read_skill_resource({ name, path })` -> fetches a whitelisted reference file
 * - Strictly fail-closed: rejects any skill not authorized for the current Turn,
 *   and rejects path traversal (`..`, leading `/`, backslashes, control chars).
 */

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_DESC_CHARS = 500

export function formatAvailableSkillsReminder(availableSkills) {
  if (!Array.isArray(availableSkills) || availableSkills.length === 0) return ''
  const lines = ['<available_skills>']
  for (const s of availableSkills) {
    if (!s || typeof s.slug !== 'string' || !SLUG_RE.test(s.slug)) continue
    const desc = String(s.description ?? '').trim().slice(0, MAX_DESC_CHARS)
    const when = s.whenToUse ? ` (whenToUse: ${String(s.whenToUse).trim().slice(0, 200)})` : ''
    const resList = Array.isArray(s.resources) && s.resources.length > 0
      ? ` [resources: ${s.resources.join(', ')}]`
      : ''
    lines.push(`- ${s.slug}${s.version ? `@${s.version}` : ''}: ${desc}${when}${resList}`)
  }
  lines.push('</available_skills>')
  lines.push('Call `load_skill({ name })` before following a skill; call `read_skill_resource({ name, path })` only for listed resources.')
  return lines.join('\n')
}

function isSafeRelativeResourcePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 240) return false
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) return false
  const segments = relPath.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false
  }
  return true
}

export function registerReadOnlySkillTools(agentCtx, options) {
  const {
    sessionId,
    turnScopeRef,
    turnSkillsRef,
    skillsBaseUrl,
    internalSecret,
    fetchImpl = globalThis.fetch,
  } = options

  const resolveAuthorizedSkill = (slug) => {
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
      throw new Error(`Invalid skill name "${slug}"`)
    }
    const list = turnSkillsRef?.current
    if (!Array.isArray(list)) {
      throw new Error(`Skill "${slug}" is not enabled for this turn`)
    }
    const found = list.find((s) => s?.slug === slug)
    if (!found) {
      throw new Error(`Skill "${slug}" is not authorized for this turn (fail-closed)`)
    }
    return found
  }

  const resolveBaseUrl = () => {
    const scope = turnScopeRef?.current
    const url = (scope?.skillsBaseUrl || skillsBaseUrl || '').replace(/\/+$/, '')
    if (!url) {
      throw new Error('Control-plane skillsBaseUrl is not configured (fail-closed)')
    }
    return url
  }

  const disposeLoad = agentCtx.tools.register({
    name: 'load_skill',
    description:
      'Load the full SKILL.md instruction body for one read-only skill listed in <available_skills>.',
    parameters: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'kebab-case skill slug from <available_skills>' },
      },
    },
    output: {
      schema: { type: 'object' },
      render(_args, value) {
        return [{
          type: 'text',
          text: `<skill_content name="${value.slug}" version="${value.version ?? ''}">\n${value.body ?? ''}\n</skill_content>`,
        }]
      },
    },
    isConcurrencySafe() {
      return true
    },
    async execute(args, exec) {
      const skill = resolveAuthorizedSkill(args.name)
      const scope = turnScopeRef?.current
      const baseUrl = resolveBaseUrl()
      const res = await fetchImpl(
        `${baseUrl}/sessions/${encodeURIComponent(sessionId)}/skills/${encodeURIComponent(skill.slug)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Worker-Secret': internalSecret || '',
            ...(scope?.tenantId ? { 'X-Tenant-Id': scope.tenantId } : {}),
            ...(scope?.requestId ? { 'X-Request-Id': scope.requestId } : {}),
          },
          body: JSON.stringify({
            tenantId: scope?.tenantId,
            userId: scope?.userId,
          }),
          signal: exec.signal,
        },
      )
      if (!res.ok) {
        throw new Error(`load_skill(${skill.slug}) failed (${res.status}): ${await res.text()}`)
      }
      const raw = await res.json()
      const data = raw?.data ?? raw
      return {
        slug: data.slug ?? skill.slug,
        version: data.version ?? skill.version ?? '',
        contentHash: data.contentHash ?? '',
        body: data.body ?? '',
        resources: data.resources ?? skill.resources ?? [],
      }
    },
  })

  const disposeResource = agentCtx.tools.register({
    name: 'read_skill_resource',
    description:
      'Read one whitelisted reference file (e.g. references/rhythm-rules.md) belonging to an authorized read-only skill.',
    parameters: {
      type: 'object',
      required: ['name', 'path'],
      properties: {
        name: { type: 'string', description: 'kebab-case skill slug from <available_skills>' },
        path: { type: 'string', description: 'Relative resource path listed under the skill' },
      },
    },
    output: {
      schema: { type: 'object' },
      render(_args, value) {
        return [{
          type: 'text',
          text: `<skill_resource name="${value.slug}" path="${value.path}">\n${value.content ?? ''}\n</skill_resource>`,
        }]
      },
    },
    isConcurrencySafe() {
      return true
    },
    async execute(args, exec) {
      const skill = resolveAuthorizedSkill(args.name)
      if (!isSafeRelativeResourcePath(args.path)) {
        throw new Error(`Invalid skill resource path "${args.path}" (fail-closed)`)
      }
      if (Array.isArray(skill.resources) && skill.resources.length > 0 && !skill.resources.includes(args.path)) {
        throw new Error(`Resource "${args.path}" is not declared by skill "${skill.slug}" (fail-closed)`)
      }
      const scope = turnScopeRef?.current
      const baseUrl = resolveBaseUrl()
      const res = await fetchImpl(
        `${baseUrl}/sessions/${encodeURIComponent(sessionId)}/skills/${encodeURIComponent(skill.slug)}/resource`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Worker-Secret': internalSecret || '',
            ...(scope?.tenantId ? { 'X-Tenant-Id': scope.tenantId } : {}),
            ...(scope?.requestId ? { 'X-Request-Id': scope.requestId } : {}),
          },
          body: JSON.stringify({
            tenantId: scope?.tenantId,
            userId: scope?.userId,
            path: args.path,
          }),
          signal: exec.signal,
        },
      )
      if (!res.ok) {
        throw new Error(`read_skill_resource(${skill.slug}, ${args.path}) failed (${res.status}): ${await res.text()}`)
      }
      const raw = await res.json()
      const data = raw?.data ?? raw
      return {
        slug: data.slug ?? skill.slug,
        path: data.path ?? args.path,
        content: data.content ?? '',
      }
    },
  })

  return () => {
    disposeLoad()
    disposeResource()
  }
}
