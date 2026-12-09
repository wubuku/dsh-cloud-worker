# dsh-cloud-worker 面向 Generative UI 的前置协议与桥接增强规划

> **状态**：已完成并合入 `main`（commit `9df2f8d`，已推送 `origin/main`；46/46 `npm test` + `npm run verify:docker` 4/4 阶段全绿，SceneMill 控制面与 ESA 100% 零回归）  
> **日期**：2026-12-09  
> **目标仓库**：`dsh-cloud-worker`  
> **相关契约文档**：[SPI-CONTRACT.md](../SPI-CONTRACT.md)、[LOCAL-DEVELOPMENT.md](../LOCAL-DEVELOPMENT.md)、[cloud-demo-test-hooks.md](../cloud-demo-test-hooks.md)、[streaming-and-tool-protocol-enhancement-plan.md](./streaming-and-tool-protocol-enhancement-plan.md)

---

## 1. 问题、前置评估结论与成功标准

### 1.1 前置评估结论：`dsh-cloud-worker` 是否需要改进？

**需要，但只需 4 项窄范围、纯增量（Additive-Only）、完全业务中立的协议与桥接增强。**

当控制面与前端（如星幕 SceneMill 或其他 SaaS 控制面）落地 Generative UI（Keyed Tool UI、可编辑持久化提案卡、双向 UI 上下文与只读视图编排）时，当前 `dsh-cloud-worker` 在“MCP 工具结果 ↔ DSH 会话日志 ↔ NDJSON 流”之间存在 4 处结构性断口：
1. MCP 返回的 UI 呈现数据与喂给 LLM 的文本未分离，且 `tool_result` NDJSON 帧只输出截断至 300 字符的纯文本 `summary`，前端无法零往返渲染结构化 Tool UI，也无法在刷新回放时还原。
2. 只有硬编码的 `propose_video_generation` 能触发 `approval_required` + `exec.concludeTurn()`；任意业务 MCP 工具在服务端创建持久化提案后，Worker 无法识别暂停意图，导致模型继续空转调用后续工具。
3. 缺少非破坏性 UI 编排提示（如聚焦节点、打开实体抽屉）的实时 NDJSON 转发通道。
4. `POST /internal/v1/turns` 缺少独立的回合级结构化 `uiState` 输入槽位，控制面无法在不污染用户原始对话气泡的前提下把界面选中态可靠送入模型并落盘回放（`Model-visible ⟺ logged`）。

### 1.2 成功标准（完成后可观察到的行为）

1. MCP 工具返回可选 `_meta.dshPresentation`（兼容 `_meta.presentation`）时：
   - Worker 借助 `@deepseek-ai/dsh-tools` 原生 `output.presentationMeta` 将净化后的载荷持久化在 `tool/result` 会话事件的 `event.data.meta` 中，并通过 NDJSON `tool_result` 帧输出 `presentation`（或超限/非法时的 `presentationTruncated: true`）；
   - 喂给 LLM 的 `tool` 结果文本中**完全不包含** `_meta.dshPresentation` / `_meta.presentation` / `_meta.dshControl`。
2. 任意成功返回的 MCP 工具（`isError !== true`）附带 `_meta.dshControl.concludeTurn === true` 时，Worker 按序输出可选 `approval_required` 与 `tool_result`，随后立即以 `turn_ended` 结束本轮，**不再发起下一轮 LLM 调用**。
3. 任意成功返回的 MCP 工具附带合法 `_meta.dshControl.uiCommands` 时，Worker 实时输出 `ui_command` NDJSON 帧（单次 ≤ 8 条、≤ 4 KiB）。
4. `POST /internal/v1/turns` 携带合法 `uiState`（plain object，≤ 8 KiB）时，Worker 将其格式化为确定性 `<ui_state>` 块写入本轮 `user/message`（模型可见且持久落盘）；非法类型或超限时在流启动前直接返回 `400 INVALID_UI_STATE`。
5. `ScriptedDemoLlmAdapter`（`cloud-demo`）新增通用确定性 MCP 派发钩子 `[mcp:<rawToolName>[:<jsonArgs>]]`，零外部 LLM 密钥即可驱动任意 Mock MCP 工具端到端验证上述 4 项能力。
6. 全套 `npm test` 与 `npm run verify:docker`（`--read-only` + `--memory 512m`）全绿，对 ESA 等既有控制面 100% 向后兼容。

---

## 2. 范围与非目标

### 2.1 本次修改范围

- `src/plugins/tool-bridge.mjs`：MCP `_meta` 旁路提取与净化纯函数、`output.render` 与原生 `output.presentationMeta` 分离、`onUiCommand` 与通用 `_meta.dshControl.concludeTurn` + `proposal` 处理（严格守卫 `isError !== true`）。
- `src/plugins/http-worker.mjs`：`uiState` 入口校验与 `<ui_state>` 格式化注入、`turnUiCommandSink` 绑定与 `ui_command` 帧转发、`session/event` `tool/result` 读取 `event.data.meta` 合并 `presentation` / `presentationTruncated`。
- `src/plugins/llm-adapters.mjs`：`ScriptedDemoLlmAdapter` 新增通用 `[mcp:<rawToolName>[:<jsonArgs>]]` 确定性派发钩子。
- `src/test/tool-bridge.test.mjs`（新建）与 `src/test/worker-smoke.test.mjs`：补齐红绿单测与真实 DSH 内核集成测试。
- `docs/SPI-CONTRACT.md` 与 `docs/cloud-demo-test-hooks.md`：同步更新契约与离线钩子文档。

### 2.2 明确非目标（Out of Scope）

- **不修改上游 `vendor/deepseek-harness` 内核源码**：全部复用已安装 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/dsh-session` 的既有接口。
- **不在 Worker 内硬编码任何具体业务产品名、卡片 Schema、提案 `actionType` 或业务文案**。
- **不在 Worker 执行提案确认/计费/落库逻辑**（仍归属控制面）。
- **不在 Worker 持久化 `ui_command` 历史**（`ui_command` 属于瞬态实时视图提示；是否记录审计由控制面自行决定）。
- **不删除或改变既有 `enableVideoProposalTool` / `propose_video_generation` 的任何契约与行为**。

---

## 3. 现状证据（基于源码与已安装 DSH 类型核实）

| 检查点 | 代码 / 类型锚点 | 核实事实 |
| :--- | :--- | :--- |
| DSH 原生 `presentationMeta` | `node_modules/@deepseek-ai/dsh-tools/lib/types/contracts.d.ts`（`ToolOutputDefinition`） | 已安装的 `@deepseek-ai/dsh-tools` 原生声明 `presentationMeta?(args: unknown, value: JsonValue): JsonValue`，其返回值由执行管线直接持久化在 `tool/result` 会话事件的 `event.data.meta` 上，且不喂给 LLM |
| DSH `presentationMeta` 返回值硬约束 | `deepseek-harness/packages/core/tools/src/pipeline.ts`（`createSuccessResult` / `snapshotProjection`） | 若工具声明了 `output.presentationMeta`，其返回值必须为可无损序列化的 `JsonValue`（返回 `undefined` 会触发 `ToolOutputError`）；无呈现载荷时**必须返回 `null`** |
| DSH `ToolRunContext.callId` 与 `concludeTurn` | `node_modules/@deepseek-ai/dsh-tools/lib/types/contracts.d.ts`（`ToolExecutionInput`、`ToolRunContext`、`ToolExecutionFailure`） | `exec.callId` 由执行管线保证存在；`exec.concludeTurn()` 仅在成功返回（`ToolExecutionSuccess`）时生效，`ToolExecutionFailure` 明确声明 `concludesTurn?: never` |
| DSH `tool/result` 事件持久化结构 | `deepseek-harness/packages/core/session/src/types.ts`（`SessionEventMap['tool/result']`） | 事件结构为 `{ turn, step, message: ToolResultMessage, error?, meta?: JsonValue }`，支持冷恢复与历史回放 |
| Worker MCP 工具注册现状 | `src/plugins/tool-bridge.mjs`（`registerScopedMcpTools`） | 当前仅声明 `output.render(_args, value) => [{ type: 'text', text: JSON.stringify(value) }]`，未声明 `presentationMeta`，未剥离 `_meta`，且仅 `propose_video_generation` 调用 `onProposal` + `exec.concludeTurn()` |
| Worker Turn 输入与帧转发现状 | `src/plugins/http-worker.mjs`（`CloudHttpWorker.#handleTurn`） | `tool/result` 仅转发 `callId/name/isError/durationMs/summary`；无 `ui_command` 帧；用户消息仅拼接 `[workspaceReminder, skillsReminder, promptText]` |

---

## 4. 约束、不变量与向后兼容保证

1. **严格向后兼容（Additive Only，对 ESA 与既有控制面零破坏）**：
   - 新增请求字段（`uiState`）、MCP 返回 `_meta` 键（`dshPresentation` / `presentation` / `dshControl`）与 NDJSON 新增帧/字段（`ui_command`、`tool_result.presentation`、`tool_result.presentationTruncated`）全部可选；
   - 不识别新帧/字段的控制面（如 ESA `switch (type) { default -> {} }`）天然安全忽略；
   - 不含 `_meta` 的 MCP 工具与不传 `uiState` 的 Turn 行为 100% 不变。
2. **错误态 Fail-Closed 护栏**：
   - 当 MCP `tools/call` 返回 `isError === true` 时，**禁止**执行 `onUiCommand`、`onProposal` 与 `exec.concludeTurn()`，防止异常/失败调用触发伪造的审批暂停或界面跳转。
3. **模型上下文洁净原则**：
   - 喂给 LLM 的 `output.render` 仅序列化剥离 `_meta.dshPresentation` / `_meta.presentation` / `_meta.dshControl` 后的业务结果；若 `_meta` 剥离后为空对象则一并移除 `_meta`。
4. **严格载荷上限与 Fail-Closed 净化（保护 `--read-only` + `512 MiB` 容器）**：
   - `presentation`：仅允许可无损 JSON 序列化的 plain object 或 array，UTF-8 序列化上限 **16 KiB**（`16_384` 字节）；递归检查所有字符串值，若命中长度 > **2 KiB**（`2_048` 字节）的 inline `data:*;base64,` URI 或超限/非法类型，均 fail-closed 丢弃对象并标记 `presentationTruncated: true`（不抛错、不中断 Turn）。
   - `uiCommands`：单次工具调用最多 **8 条**、总 UTF-8 序列化上限 **4 KiB**（`4_096` 字节）；每条必须是 `{ command: string (trim 后 1..128 字符), args?: plain object }`，非法条目丢弃，超量条目截断。
   - `uiState`：`POST /internal/v1/turns` 若提供非 `null`/`undefined` 的 `uiState`，必须是 plain object（非数组、非原始值）且 UTF-8 序列化 ≤ **8 KiB**（`8_192` 字节）；否则在流启动前直接返回 `400 { code: "INVALID_UI_STATE", error: ... }`。
5. **并行安全与生命周期清理**：
   - 借助 DSH 原生 `output.presentationMeta` 随 `tool/result` 绑定，并行执行的 `isConcurrencySafe: true` 工具之间**零共享可变队列、零串单竞态**；
   - 新增 `entry.turnUiCommandSink` 与既有 `entry.turnSink` 一致，严格在 `#handleTurn` 的 `finally` 块中置 `undefined`。

---

## 5. 推荐方案与设计细节

### 5.1 为什么采用 DSH 原生 `output.presentationMeta`（而非外挂内存 Map）

| 维度 | 备选：Worker 侧内存 `Map<callId, presentation>` | 推荐：DSH 原生 `output.presentationMeta` |
| :--- | :--- | :--- |
| 会话持久化与冷恢复回放 | 仅存在于 NDJSON 实时流，DSH Session 事件流中丢失 | **原生落盘在 `tool/result` 事件的 `event.data.meta`**，冷恢复/回放 100% 保留 |
| 并行工具调用安全性 | 需手动维护 `callId` 映射与异常清理 | 由 DSH `ToolExecutionPipeline` 绑定到单次 `ToolExecutionSuccess`，零竞态 |
| 模型上下文隔离 | 需额外确保不泄漏 | DSH 契约明确 `render` 面向模型、`meta` 面向 Host/Client 呈现，天然隔离 |

**关键实现细节**：
- 在 `tool-bridge.mjs` 中，MCP 工具的 `execute(args, exec)` 返回内部规范包装对象：
  ```js
  {
    modelResult,          // 剥离 _meta.dshPresentation / _meta.presentation / _meta.dshControl 后的结果
    presentationMeta,     // null，或 { presentation }，或 { presentationTruncated: true }
  }
  ```
  - `output.schema` 仍为 `{ type: 'object' }`；`value` 仅限执行期使用，DSH 不会把 `value` 写入持久化事件。
  - `output.render(_args, value)` 返回 `[{ type: 'text', text: JSON.stringify(value.modelResult) }]`。
  - `output.presentationMeta(_args, value)` 返回 `value.presentationMeta ?? null`（**严禁返回 `undefined`**，以满足 DSH `snapshotProjection` 的 lossless JSON 约束）。

### 5.2 MCP `_meta` 旁路提取与净化（`src/plugins/tool-bridge.mjs`）

新增并导出三个纯函数：
1. `sanitizePresentationPayload(rawValue, maxBytes = 16_384)`：
   - 若 `rawValue === undefined || rawValue === null`，返回 `null`；
   - 校验为 plain object 或 array，递归扫描字符串值拒绝 > 2048 字符的 `^data:[^;]+;base64,`（大小写不敏感）；
   - `JSON.stringify` 捕获循环引用/不可序列化值并检查 `Buffer.byteLength(serialized, 'utf8') <= maxBytes`；
   - 通过返回 `{ presentation: JSON.parse(serialized) }`，否则 fail-closed 返回 `{ presentationTruncated: true }`。
2. `sanitizeUiCommands(rawCommands, { maxCount = 8, maxBytes = 4_096 } = {})`：
   - 非数组返回 `[]`；逐条校验 `isPlainObject(item)`、`command` trim 后长度 `1..128`、`args === undefined || isPlainObject(args)`；
   - 累计 JSON 字节数超过 `maxBytes` 或条数达 `maxCount` 即停止追加。
3. `extractMcpSideband(rawResult)`：
   - 非 plain object 时直接返回 `{ modelResult: rawResult, presentationMeta: null, uiCommands: [], control: null }`；
   - 提取 `rawMeta = isPlainObject(rawResult._meta) ? rawResult._meta : null`；
   - 呈现载荷按优先级读取 `rawMeta?.dshPresentation !== undefined ? rawMeta.dshPresentation : rawMeta?.presentation` 并调用 `sanitizePresentationPayload`；
   - 仅当 `rawResult.isError !== true` 时解析 `rawMeta?.dshControl`：提取 `concludeTurn === true`、`proposal`（非空 plain object）与 `sanitizeUiCommands(rawMeta.dshControl.uiCommands)`；
   - 构造浅拷贝 `modelResult`，删除 `_meta` 中的 `dshPresentation`、`presentation`、`dshControl`（若 `_meta` 变空则删除 `_meta` 键本身）。

在 `registerScopedMcpTools` 的 `execute(args, exec)` 中（调用 `callMcpTool` 含 401 重试成功后）：
```js
const sideband = extractMcpSideband(rawResult)
const callId = exec?.callId != null ? String(exec.callId) : ''
if (sideband.uiCommands.length > 0) {
  for (const cmd of sideband.uiCommands) {
    onUiCommand?.({ callId, name: publicName, command: cmd.command, ...(cmd.args ? { args: cmd.args } : {}) })
  }
}
if (sideband.control?.proposal) {
  onProposal?.(sideband.control.proposal)
}
if (sideband.control?.concludeTurn === true) {
  exec.concludeTurn()
}
return {
  modelResult: sideband.modelResult,
  presentationMeta: sideband.presentationMeta,
}
```

**精确 NDJSON 帧到达顺序**：
由于 `onUiCommand` 与 `onProposal` 在 `execute()` 内同步触发，随后 DSH 管线落盘并发出 `session/event` `tool/result`，最后结束 Turn，因此单次 MCP 工具触发完整控制信封时的确定性帧序为：
`tool_call` → `ui_command`*（0..8 条）→ `approval_required`?（可选）→ `tool_result`（含可选 `presentation` / `presentationTruncated`）→ `turn_ended`（含 `proposals` 数组）。

### 5.3 `CloudHttpWorker` 扩展（`src/plugins/http-worker.mjs`）

1. **新增导出纯函数 `validateUiState(uiState, maxBytes = 8_192)` 与 `formatUiStateReminder(uiState)`**：
   - `validateUiState`：允许 `undefined` / `null`（返回 `{ ok: true, normalized: null }`）；否则必须为 plain object，按字典序递归稳定序列化（`stableStringify`），检查 UTF-8 字节数 ≤ `maxBytes`，不通过返回 `{ ok: false, error: '...' }`。
   - `formatUiStateReminder`：非空时输出：
     ```text
     [Current UI Context (read-only snapshot for this turn)]
     <ui_state>
     {"canvasId":"cv_1","selectedNodeIds":["n1"]}
     </ui_state>
     ```
2. **`#handleTurn` 校验与注入**：
   - 在 `writeHead(200)` 前校验 `validateUiState(payload.uiState)`，失败返回 `400 { type: 'turn_error', sessionId, code: 'INVALID_UI_STATE', message }`；
   - 将 `uiStateReminder` 拼入 `combinedText = [workspaceReminder, skillsReminder, uiStateReminder, promptText].filter(Boolean).join('\n\n')`。
3. **绑定 `turnUiCommandSink` 与转发 `tool_result` 呈现载荷**：
   - `entry` 新增 `turnUiCommandSink = { current: undefined }`，在 `#ensureHandle` 传给 `registerScopedMcpTools({ ..., onUiCommand: (evt) => turnUiCommandSink.current?.(evt) })`；
   - `#handleTurn` 绑定 `entry.turnUiCommandSink.current = (evt) => writeFrame({ type: 'ui_command', ...evt })`，并在 `finally` 清空；
   - `session/event` 的 `tool/result` 分支读取 `const meta = event.data?.meta`：若 `meta && typeof meta === 'object'`，附加 `...(meta.presentation !== undefined ? { presentation: meta.presentation } : {})` 与 `...(meta.presentationTruncated === true ? { presentationTruncated: true } : {})`。

### 5.4 `ScriptedDemoLlmAdapter` 通用确定性 MCP 派发钩子（`src/plugins/llm-adapters.mjs`）

在 `ScriptedDemoLlmAdapter.stream` 的 `!hasToolResult` 分支中，新增业务中立的通用 MCP 派发钩子：
- 语法：`[mcp:<rawToolName>]` 或 `[mcp:<rawToolName>:<jsonArgs>]`（其中 `rawToolName` 匹配 `[A-Za-z0-9_.-]+`，`jsonArgs` 为合法 JSON 对象，解析失败回退 `{}`）。
- 行为：调用 `this.toolCall(this.publicToolName(rawToolName), parsedArgs, usage)`，产出标准 `tool-call` 块；
- 价值：控制面和 `worker-smoke.test.mjs` 可在零外部 LLM 密钥下，用任意本地 Mock MCP 工具（返回 `_meta.dshPresentation` / `_meta.dshControl`）确定性驱动完整 Generative UI 协议链路，无需在 Worker 中硬编码任何假业务工具。

---

## 6. 实施步骤（按依赖顺序）

| 步骤 | 目标文件与代码锚点 | 具体改动 | 退出条件 |
| :--- | :--- | :--- | :--- |
| **Step 1** | `src/plugins/tool-bridge.mjs` | 1. 新增并导出 `sanitizePresentationPayload`、`sanitizeUiCommands`、`extractMcpSideband`<br>2. 改造 `registerScopedMcpTools` 使用 `{ modelResult, presentationMeta }` + 原生 `output.presentationMeta`（缺失返回 `null`）<br>3. 接入 `onUiCommand` 与受 `isError !== true` 守卫的 `_meta.dshControl`（`proposal` + `concludeTurn`） | `node --test src/test/tool-bridge.test.mjs` 全绿 |
| **Step 2** | `src/plugins/http-worker.mjs` | 1. 新增并导出 `validateUiState`、`formatUiStateReminder`<br>2. `#handleTurn` 增加 `400 INVALID_UI_STATE` 入口校验与 `<ui_state>` 注入<br>3. 接入 `turnUiCommandSink` 输出 `ui_command` 帧；`tool/result` 帧合并 `event.data.meta` 的 `presentation` / `presentationTruncated` | 既有全部测试零回归 |
| **Step 3** | `src/plugins/llm-adapters.mjs` | 在 `ScriptedDemoLlmAdapter.stream` 新增通用 `[mcp:<rawToolName>[:<jsonArgs>]]` 派发钩子（保留 `nextBlockIndex` 兼容 `[reasoning]` 组合使用） | `node --test src/test/llm-adapters.test.mjs` 全绿 |
| **Step 4** | `src/test/tool-bridge.test.mjs`（新建）<br>`src/test/worker-smoke.test.mjs` | 补齐第 7 节全部红绿单测与真实 DSH 内核端到端集成测试 | `npm test` 全部测试文件全绿 |
| **Step 5** | `docs/SPI-CONTRACT.md`<br>`docs/cloud-demo-test-hooks.md` | 更新 §1.1 `uiState` 请求字段、§1.2 `ui_command` 与 `tool_result.presentation` 帧定义、§2.4 MCP `_meta` 扩展信封规范与 `[mcp:...]` 钩子说明 | 文档与实现逐字段一致；`npm run verify:docker` 通过 |

---

## 7. 验证计划

### 7.1 单元测试（`src/test/tool-bridge.test.mjs` & `src/test/llm-adapters.test.mjs`）

1. **呈现载荷提取与净化（红→绿）**：
   - 合法 `_meta.dshPresentation` 与 `_meta.presentation` 别名准确提取，且 `modelResult` 中已彻底剥离（`_meta` 变空时连 `_meta` 键一并删除）；
   - 超过 `16 KiB` 的载荷被丢弃且返回 `{ presentationTruncated: true }`；
   - 包含 > `2 KiB` `data:image/png;base64,...` 的载荷被 fail-closed 拦截并返回 `{ presentationTruncated: true }`；
   - 不含 `_meta` 的结果返回 `presentationMeta: null`（非 `undefined`）且 `modelResult` 原样透传。
2. **UI 命令校验与错误态 Fail-Closed（红→绿）**：
   - 合法 `uiCommands`（≤ 8 条 / ≤ 4 KiB）原样保留；非法 `command`、非 plain object `args`、超过 8 条或超过 4 KiB 被安全过滤/截断；
   - `rawResult.isError === true` 时即使携带 `_meta.dshControl`（含 `proposal`、`uiCommands`、`concludeTurn: true`），也**完全忽略**不触发任何副作用。
3. **`uiState` 校验与稳定序列化（红→绿）**：
   - 合法嵌套 plain object 产出确定性键排序的 `<ui_state>` 块；
   - 数组、字符串、数字或 > `8 KiB` 的 `uiState` 被 `validateUiState` 拒绝。
4. **`[mcp:...]` 离线钩子**：覆盖无参数 `[mcp:demo_gallery]`、带 JSON 参数 `[mcp:demo_gallery:{"limit":3}]` 以及与 `[reasoning]` 组合调用。

### 7.2 真实 DSH 内核集成测试（`src/test/worker-smoke.test.mjs`）

1. **端到端 `tool_result.presentation` + 持久化回放 + 模型上下文洁净**：
   - 本地 Mock MCP Server 返回带 `_meta.dshPresentation` 的工具结果，驱动真实 `CloudHttpWorker` + `cloud-proxy` Mock LLM；
   - 断言 NDJSON `tool_result` 帧携带精确 `callId` 与 `presentation`；
   - 断言第二轮发往 LLM Proxy 的 `role: 'tool'` 消息**不包含** `_meta.dshPresentation`；
   - 断言持久化回调 `POST /sessions/:id/events` 落盘的 `tool/result` 事件中 `data.meta.presentation` 完整存在（证明冷恢复可回放）。
2. **并行只读 MCP 工具零串单**：
   - Mock LLM 单步并发发起 2 个 `isConcurrencySafe`（`readOnlyHint: true`）的同名 MCP 工具调用（不同延迟、不同 `_meta.dshPresentation`），断言两条 `tool_result` 帧各自 `callId` 与对应 `presentation` 100% 精确匹配。
3. **端到端通用 MCP 提案暂停握手（红→绿）**：
   - Mock MCP 工具返回 `_meta.dshControl: { concludeTurn: true, proposal: { proposalId: 'prop_mcp_1', action: 'batch_image_gen' }, uiCommands: [{ command: 'canvas.focus_nodes', args: { nodeIds: ['n1'] } }] }`；
   - 断言 NDJSON 严格按序输出 `tool_call` → `ui_command` → `approval_required` → `tool_result` → `turn_ended`（含 `proposals: [{ proposalId: 'prop_mcp_1', ... }]`），且 **LLM Proxy 仅被调用 1 次**（未继续空转第二轮）。
4. **错误态 MCP 不触发暂停/UI 命令**：
   - Mock MCP 工具返回 `isError: true` 且附带 `_meta.dshControl`，断言不发出 `ui_command` 与 `approval_required`，且 LLM 正常进入第二轮处理错误。
5. **端到端 `uiState` 注入与超限拒绝**：
   - 合法 `uiState` 随 Turn 发送，断言 LLM Proxy 收到的用户消息及持久化 `user/message` 事件均包含 `<ui_state>` 块；
   - 超限（> 8 KiB）或数组 `uiState` 直接返回 HTTP `400`（`code: "INVALID_UI_STATE"`）。
6. **既有回归**：全量 `npm test` 零失败，验证不带新字段的旧请求与 `enableVideoProposalTool` 100% 绿灯。

### 7.3 容器交付门禁

```bash
npm run link:runtime
npm test
npm run verify:docker
```

---

## 8. 发布、回退与遗留事项

### 8.1 发布与回退

- **兼容窗口**：本规划全部为纯增量扩展，可独立先行构建并发布新版 `dsh-cloud-worker` 镜像；ESA（`enterprise-superagent`）与未升级的 SceneMill 无需停机或同步改动即可继续运行。
- **回退策略**：直接将容器镜像 tag 回退至前一版本即可，无持久化 schema 变更或不可逆数据迁移。

### 8.2 遗留事项（不阻断本次实施）

| 事项 | 影响 | 推荐默认 | 重新评估触发条件 |
| :--- | :--- | :--- | :--- |
| 内置非 MCP 工具（如 `vfs_edit` / `vfs_write`）的 `presentationMeta` | 当前仅 MCP 工具桥接接入 `presentationMeta`，VFS 工具仍输出纯文本结果 | 暂不改造 `workspace-vfs.mjs`，由控制面或后续批次按需为 VFS 补齐 diff 呈现载荷 | 当 SceneMill Phase 1 需要展示内联 VFS Diff 富卡片且不愿在前端二次拉取文件版本时再扩展 |
| 单次 `presentation` 上限可配置化（环境变量覆盖 `16 KiB`） | 固定 `16 KiB` 已足以承载 20+ 项缩略图列表或中等表格，防止 SSE 膨胀 | 默认硬编码常量 `16_384` 字节，不新增额外运维环境变量 | 当某类只读分析图表（L4）实测频繁触发 `presentationTruncated: true` 时再评估开放上限或改为引用链接 |

---

## 9. 实施与验证记录（2026-12-09）

- **合并提交**：`9df2f8d`（fast-forward 合入 `main` 并推送 `origin/main`，父提交 `4bd0e9a`；隔离 worktree 与分支 `feat/generative-ui-prerequisites` 已清理）。
- **改动文件（8 个，+957 / -12）**：
  - 核心实现：`src/plugins/tool-bridge.mjs`、`src/plugins/http-worker.mjs`、`src/plugins/llm-adapters.mjs`
  - 测试覆盖：`src/test/tool-bridge.test.mjs`（新建，14 条单测）、`src/test/llm-adapters.test.mjs`、`src/test/worker-smoke.test.mjs`（新增 5 条真实 DSH 内核集成用例）
  - 契约文档：`docs/SPI-CONTRACT.md`、`docs/cloud-demo-test-hooks.md`
- **验证门禁**：
  - `npm test`（`main` 合入后复跑）：**46/46 PASS（0 fail）**，覆盖呈现载荷净化/超限截断/inline base64 拦截、`isError` fail-closed、并行只读工具零串单、通用 `_meta.dshControl.concludeTurn` 提案暂停握手（LLM 仅调 1 次）、`uiState` 注入与 `400 INVALID_UI_STATE` 拒绝、`[mcp:...]` 离线钩子及旧契约回归。
  - `npm run verify:docker`（`bash scripts/release.sh dev`）：**4/4 阶段 PASS**（`dsh-cloud-worker:dev` 镜像 172 MB，`--read-only` + `--memory 512m` 容器健康检查 `UP` 与 Prometheus 指标验收通过）。
- **下游零回归确认**：
  - SceneMill（`seedance-research`）：`AgentSessionService` NDJSON `switch (type)` 含 `default -> {}` 安全忽略 `ui_command` 且按字段按需读取 `tool_result`；`AgentDshWorkerBridgeController` 持久化 SPI 接受原生 `JsonNode` JSONB 无损落盘 `data.meta`；不传 `uiState` 时 Worker 100% no-op。星幕 Agent 控制面单元测试复跑全绿：**33/33 PASS（0 failures, 0 errors, 0 skipped）**（`AgentDshWorkerTokenRefreshTest` 12 + `AgentStreamingAndPersistenceUnitTest` 4 + `AgentCloudSkillBridgeTest` 2 + `AgentControlPlaneUnitTest` 15）。
  - ESA（`enterprise-superagent`）：`DshCloudWorkerClient.parseNdjsonStream` 含 `default -> {}`，`AgentDshPersistenceController` 无变动，100% 向后兼容。
