import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_INLINE_DATA_URI_CHARS,
  MAX_PRESENTATION_BYTES,
  MAX_UI_COMMANDS,
  MAX_UI_COMMANDS_BYTES,
  extractMcpSideband,
  sanitizePresentationPayload,
  sanitizeUiCommands,
} from '../plugins/tool-bridge.mjs'
import {
  MAX_UI_STATE_BYTES,
  formatUiStateReminder,
  validateUiState,
} from '../plugins/http-worker.mjs'

test('sanitizePresentationPayload handles absent, valid, oversized, and inline base64 data URI payloads', () => {
  assert.equal(sanitizePresentationPayload(undefined), null)
  assert.equal(sanitizePresentationPayload(null), null)

  const validObj = sanitizePresentationPayload({ kind: 'card', title: '分镜检查', count: 3 })
  assert.deepEqual(validObj, { presentation: { kind: 'card', title: '分镜检查', count: 3 } })

  const validArr = sanitizePresentationPayload([{ kind: 'badge', text: 'OK' }])
  assert.deepEqual(validArr, { presentation: [{ kind: 'badge', text: 'OK' }] })

  // Non-object/non-array primitives are rejected
  assert.deepEqual(sanitizePresentationPayload('raw string'), { presentationTruncated: true })
  assert.deepEqual(sanitizePresentationPayload(42), { presentationTruncated: true })

  // Small inline data URI (<= 2 KiB) is permitted
  const smallDataUri = `data:image/png;base64,${'A'.repeat(64)}`
  assert.deepEqual(
    sanitizePresentationPayload({ kind: 'thumb', url: smallDataUri }),
    { presentation: { kind: 'thumb', url: smallDataUri } },
  )

  // Oversized inline base64 data URI (> 2 KiB) is rejected fail-closed even when nested
  const bigDataUri = `data:image/png;base64,${'A'.repeat(MAX_INLINE_DATA_URI_CHARS + 10)}`
  assert.deepEqual(
    sanitizePresentationPayload({ kind: 'gallery', items: [{ preview: bigDataUri }] }),
    { presentationTruncated: true },
  )

  // Payload exceeding MAX_PRESENTATION_BYTES (16 KiB) is truncated
  const oversized = { kind: 'table', text: 'x'.repeat(MAX_PRESENTATION_BYTES + 100) }
  assert.deepEqual(sanitizePresentationPayload(oversized), { presentationTruncated: true })

  // Circular reference is rejected fail-closed
  const circular = { kind: 'loop' }
  circular.self = circular
  assert.deepEqual(sanitizePresentationPayload(circular), { presentationTruncated: true })
})

test('sanitizeUiCommands filters malformed items and enforces count and byte limits', () => {
  assert.deepEqual(sanitizeUiCommands(null), [])
  assert.deepEqual(sanitizeUiCommands([]), [])

  const mixed = sanitizeUiCommands([
    null,
    'not-an-object',
    { command: '   ' },
    { command: 'x'.repeat(200) },
    { command: 'highlight_panel', args: ['not-a-plain-object'] },
    { command: '  focus_panel  ', args: { panelId: 'p-1' } },
    { command: 'open_drawer' },
  ])
  assert.deepEqual(mixed, [
    { command: 'focus_panel', args: { panelId: 'p-1' } },
    { command: 'open_drawer' },
  ])

  // Enforces MAX_UI_COMMANDS (8)
  const many = Array.from({ length: MAX_UI_COMMANDS + 4 }, (_, i) => ({
    command: `cmd_${i}`,
    args: { i },
  }))
  const boundedCount = sanitizeUiCommands(many)
  assert.equal(boundedCount.length, MAX_UI_COMMANDS)
  assert.equal(boundedCount[0].command, 'cmd_0')
  assert.equal(boundedCount.at(-1).command, `cmd_${MAX_UI_COMMANDS - 1}`)

  // Enforces MAX_UI_COMMANDS_BYTES (4 KiB)
  const bigArgs = Array.from({ length: 6 }, (_, i) => ({
    command: `big_${i}`,
    args: { payload: 'z'.repeat(1_000) },
  }))
  const boundedBytes = sanitizeUiCommands(bigArgs)
  assert.ok(boundedBytes.length > 0 && boundedBytes.length < 6)
  assert.ok(Buffer.byteLength(JSON.stringify(boundedBytes), 'utf8') <= MAX_UI_COMMANDS_BYTES)
})

test('extractMcpSideband strips sideband keys from modelResult, preserves unrelated _meta, and enforces isError fail-closed', () => {
  // Passthrough when no _meta or non-object
  assert.deepEqual(extractMcpSideband('plain'), {
    modelResult: 'plain',
    presentationMeta: null,
    uiCommands: [],
    control: null,
  })
  assert.deepEqual(extractMcpSideband({ ok: true, _meta: { traceId: 't-1' } }), {
    modelResult: { ok: true, _meta: { traceId: 't-1' } },
    presentationMeta: null,
    uiCommands: [],
    control: null,
  })

  // _meta.dshPresentation takes precedence over _meta.presentation and preserves unrelated _meta keys
  const withBoth = extractMcpSideband({
    content: [{ type: 'text', text: 'summary' }],
    _meta: {
      traceId: 'trace-42',
      dshPresentation: { kind: 'preferred', v: 2 },
      presentation: { kind: 'fallback', v: 1 },
      dshControl: {
        uiCommands: [{ command: 'select_shot', args: { shotId: 's-3' } }],
        proposal: { proposalId: 'prop_1', action: 'apply_edl' },
        concludeTurn: true,
      },
    },
  })
  assert.deepEqual(withBoth.presentationMeta, { presentation: { kind: 'preferred', v: 2 } })
  assert.deepEqual(withBoth.uiCommands, [{ command: 'select_shot', args: { shotId: 's-3' } }])
  assert.deepEqual(withBoth.control, {
    concludeTurn: true,
    proposal: { proposalId: 'prop_1', action: 'apply_edl' },
  })
  assert.deepEqual(withBoth.modelResult, {
    content: [{ type: 'text', text: 'summary' }],
    _meta: { traceId: 'trace-42' },
  })

  // Empty _meta after stripping is deleted cleanly, and _meta.presentation fallback works
  const fallbackOnly = extractMcpSideband({
    ok: true,
    _meta: { presentation: { kind: 'card', id: 'c-1' } },
  })
  assert.deepEqual(fallbackOnly.presentationMeta, { presentation: { kind: 'card', id: 'c-1' } })
  assert.equal('_meta' in fallbackOnly.modelResult, false)

  // Fail-closed: isError === true blocks uiCommands, proposal, and concludeTurn
  const errored = extractMcpSideband({
    isError: true,
    content: [{ type: 'text', text: 'boom' }],
    _meta: {
      dshPresentation: { kind: 'error_card', code: 'E_FAIL' },
      dshControl: {
        uiCommands: [{ command: 'should_not_fire' }],
        proposal: { proposalId: 'prop_blocked' },
        concludeTurn: true,
      },
    },
  })
  assert.deepEqual(errored.presentationMeta, { presentation: { kind: 'error_card', code: 'E_FAIL' } })
  assert.deepEqual(errored.uiCommands, [])
  assert.equal(errored.control, null)
  assert.equal('_meta' in errored.modelResult, false)
})

test('validateUiState and formatUiStateReminder validate bounds and produce deterministic sorted JSON', () => {
  assert.deepEqual(validateUiState(undefined), { ok: true, normalized: null })
  assert.deepEqual(validateUiState(null), { ok: true, normalized: null })
  assert.equal(validateUiState([]).ok, false)
  assert.equal(validateUiState('not-object').ok, false)
  assert.equal(validateUiState(123).ok, false)
  assert.equal(validateUiState({ blob: 'a'.repeat(MAX_UI_STATE_BYTES + 1) }).ok, false)

  const check = validateUiState({
    zRoute: '/storyboard',
    aSelection: { second: 2, first: 1 },
  })
  assert.equal(check.ok, true)
  assert.equal(check.serialized, '{"aSelection":{"first":1,"second":2},"zRoute":"/storyboard"}')

  assert.equal(formatUiStateReminder(null), '')
  assert.equal(formatUiStateReminder({}), '')
  const reminder = formatUiStateReminder(check.normalized)
  assert.match(reminder, /^\[当前环境上下文（系统自动同步，仅反映当前界面与工作区状态）\]\n/)
  assert.ok(reminder.includes('- aSelection：first: 1；second: 2'), reminder)
  assert.ok(reminder.includes('- zRoute：/storyboard'), reminder)

  const richReminder = formatUiStateReminder({
    projectId: 'prj_123',
    projectName: 'Test3',
    areaLabel: '资产库',
    route: '/projects/prj_123/world',
    scopeProfile: 'WORLD_ASSETS',
    selectedIds: ['ast_1', 'ast_2'],
    extra: { activeTab: 'characters' },
  })
  assert.ok(richReminder.includes('- 当前项目：Test3（projectId: prj_123）'), richReminder)
  assert.ok(richReminder.includes('- 当前页面：资产库（路由：/projects/prj_123/world）'), richReminder)
  assert.ok(richReminder.includes('- 当前助手作用域：WORLD_ASSETS'), richReminder)
  assert.ok(richReminder.includes('- 当前选中项：ast_1、ast_2'), richReminder)
  assert.ok(richReminder.includes('- activeTab：characters'), richReminder)
})
