# dsh-cloud-worker 流式思考、结构化工具历史与工具结果可观测性改进规划

> **状态**：已完成并合入 `main`（commit `3ae4226`，已推送 `origin/main`）  
> **日期**：2026-12-08  
> **目标仓库**：`dsh-cloud-worker`  
> **相关契约文档**：[SPI-CONTRACT.md](../SPI-CONTRACT.md)、[LOCAL-DEVELOPMENT.md](../LOCAL-DEVELOPMENT.md)、[cloud-demo-test-hooks.md](../cloud-demo-test-hooks.md)

---

## 1. 问题与成功标准

### 1.1 当前痛点

`dsh-cloud-worker` 已具备基于精简 DSH 内核的 HTTP/NDJSON 流式执行框架，但对接支持真流式 SSE 与多步工具调用的控制面时，存在四处协议与适配器缺口：

1. **缺失思考流（Reasoning）透传**：`OpenAiCompatibleProxyLlmAdapter` 忽略上游 OpenAI 兼容 SSE 中的 `delta.reasoning_content` / `delta.reasoning` 字段，`CloudHttpWorker` 也只转发 `text-delta`，导致控制面与前端在思考模型（Thinking / Reasoning）长时间推理阶段完全处于黑盒静默。
2. **结构化工具调用历史在出站序列化时丢失**：`toOpenAiMessage` 仅抽取 `type === 'text'` 块，丢弃了 `assistant` 消息中的 `tool-call` 块以及 `tool` 消息的 `toolCallId`（`tool_call_id`）。多步工具调用进入第二轮 LLM 请求时，控制面无法按 OpenAI 标准工具协议还原上下文，只能降级拼接纯文本，降低多步工具准确率。
3. **`tool_result` NDJSON 帧的 `callId` 恒为 `undefined`（既有缺陷）**：`CloudHttpWorker` 读取 `event.data.message?.callId`，但 `@deepseek-ai/dsh-llm` 的 `ToolResultMessage` 实际字段名为 `toolCallId`（以及 `source.callId`），导致 `JSON.stringify` 序列化出的每条 `tool_result` 帧都缺失 `callId`，控制面无法精确关联哪一次 `tool_call` 已完成。
4. **`tool_result` 缺乏可观测摘要与耗时**：`tool_result` 仅输出 `seq` 与 `isError`，不提供 `name`、`durationMs` 与受控脱敏的纯文本 `summary`，控制面无法在不额外反查持久化事件的前提下向终端用户展示“执行了什么、耗时多久、结果摘要是什么”。

### 1.2 成功标准（完成后可观察到的行为）

1. 当上游 `cloud-proxy` SSE 返回 `delta.reasoning_content`（或 `delta.reasoning`）、`delta.content` 与 `delta.tool_calls` 时，Worker 按真实到达顺序实时输出 `reasoning_delta`、`text_delta`、`tool_call` NDJSON 帧，零缓冲积压。
2. 多步工具调用的后续 LLM 请求体 `messages` 中，`assistant` 消息完整携带 `tool_calls` 数组，紧随其后的 `tool` 消息完整携带配对的 `tool_call_id`（及解析出的 `name`），无孤儿或未配对的工具消息。
3. 每条 `tool_result` NDJSON 帧均准确携带非空 `callId`（与前置 `tool_call.callId` 严格相等）、`name`、`isError`、`durationMs`（非负整数）及截断后的纯文本 `summary`（≤ 300 字符，不含二进制/base64 载荷）。
4. 离线 `cloud-demo` 提供确定性 `[reasoning]` 测试钩子，使任何控制面可在零外部密钥条件下端到端验收思考流与工具结果关联。
5. 全套 `npm test` 与 `npm run verify:docker`（`--read-only` + `512m` 容器冒烟）全绿，且对仅消费旧版字段的控制面保持 100% 向后兼容。

---

## 2. 范围与非目标

### 2.1 本次修改范围

- `src/plugins/llm-adapters.mjs`：
  - `OpenAiCompatibleProxyLlmAdapter.stream`：新增 `reasoning_content` / `reasoning` SSE 解析与 `reasoning` block 生命周期管理；
  - `toOpenAiMessages`（替换单条 `toOpenAiMessage`）：整列转换消息历史，完整保留 `assistant.tool_calls` 与 `tool.tool_call_id` / `name`；
  - `ScriptedDemoLlmAdapter.stream`：新增确定性 `[reasoning]` 离线测试钩子。
- `src/plugins/http-worker.mjs`：
  - `agent/assistant-stream` 订阅：新增转发 `reasoning-delta` → `{ type: 'reasoning_delta', delta }`；
  - `session/event` 订阅：修复 `tool/result` 读取 `toolCallId`（兜底 `source.callId`），记录每次 `tool/call` 的启动时间与名称，在 `tool_result` 中输出 `callId`、`name`、`isError`、`durationMs`、`summary`。
- `docs/SPI-CONTRACT.md` 与 `docs/cloud-demo-test-hooks.md`：同步更新 NDJSON 帧契约、LLM 代理请求/响应约定与离线测试钩子文档。
- `src/test/llm-adapters.test.mjs` 与 `src/test/worker-smoke.test.mjs`：补充红绿回归与集成测试。

### 2.2 明确非目标（Out of Scope）

- **不修改上游 `vendor/deepseek-harness` 子模块代码**：全部能力均复用已安装 `@deepseek-ai/dsh-llm` / `@deepseek-ai/dsh-session` 既有类型与事件机制。
- **不引入新的控制面 HTTP 端点或变更鉴权/租约模型**：`POST /internal/v1/turns`、`/cancel`、`/health`、`/metrics` 路径与鉴权头不变。
- **不在 Worker 侧增加业务语义文案或前端展示逻辑**：Worker 只输出客观结构化字段（`toolName`、`durationMs`、原始纯文本截断 `summary`），本地化/展示标签归控制面或 UI 层负责。
- **不改动 `tool_result` 的持久化结构**：DSH Session 持久化仍原样记录完整 `ToolResultMessage`，`summary` 仅用于 NDJSON 实时流帧。
- **不在本次引入图片/多模态入站消息透传**（`image` / `file` content block 保持现有文本投影策略）。

---

## 3. 现状证据（基于源码与已安装 DSH 类型核实）

| 检查点 | 实际代码 / 类型锚点 | 核实事实 |
|---|---|---|
| DSH 思考流块契约 | `node_modules/@deepseek-ai/dsh-llm/lib/types/assistant-stream.js`、`assembler.js`、`types.d.ts` | `@deepseek-ai/dsh-llm` 原生支持 `blockType: 'reasoning'`、`{ type: 'reasoning-delta', index, text }` 及 `{ type: 'reasoning', text }` 块，无需扩展 DSH 内核 |
| DSH 工具调用块契约 | `node_modules/@deepseek-ai/dsh-llm/lib/types/types.d.ts`（`ToolCallBlock`） | `ToolCallBlock` 结构为 `{ type: 'tool-call', id: ToolCallId, name: string, arguments: string }` |
| DSH 工具结果消息契约 | `node_modules/@deepseek-ai/dsh-llm/lib/types/message.d.ts`（`ToolResultMessage`） | `ToolResultMessage` 字段为 `{ role: 'tool', toolCallId: ToolCallId, source: { kind: 'tool', callId: ToolCallId }, isError?: boolean, content: readonly ContentBlock[] }`，**不存在顶层 `callId` 字段** |
| Worker `tool_result` 缺陷 | `src/plugins/http-worker.mjs`（`CloudHttpWorker.#handleTurn` 中 `session/event` 监听） | 当前代码读取 `event.data.message?.callId`，运行时恒为 `undefined`；现有测试仅断言 `f.type === 'tool_result' && f.isError === ...`，未校验 `f.callId` |
| Worker `assistant-stream` 转发 | `src/plugins/http-worker.mjs`（`offStream` 回调） | 当前仅处理 `frame.chunk.type === 'text-delta'`，忽略 `reasoning-delta` |
| LLM 代理出站消息转换 | `src/plugins/llm-adapters.mjs`（`toOpenAiMessage`） | 仅抽取 `b.type === 'text'`，导致 `assistant` 的 `tool-call` 块与 `tool` 的 `toolCallId` 全部丢失 |
| LLM 代理入站 SSE 解析 | `src/plugins/llm-adapters.mjs`（`OpenAiCompatibleProxyLlmAdapter.stream`） | 仅消费 `delta.content` 与 `delta.tool_calls`，未消费 `delta.reasoning_content` / `delta.reasoning`；`options.signal` 已透传给 `fetchImpl` 并在循环内检查 `throwIfAborted()` |

---

## 4. 约束与不变量

1. **严格向后兼容（Additive Only）**：
   - 新增 NDJSON 帧类型 `reasoning_delta`：不识别该类型的旧控制面按未知帧安全忽略（`default` 分支）。
   - `tool_result` 修复 `callId` 并新增可选字段 `name`、`durationMs`、`summary`：不删除或重命名任何既有字段（`type`、`seq`、`isError`）。
2. **业务中立与零耦合**：不出现任何特定租户或业务产品名称、工具前缀假设或业务文案；工具名与参数原样透传。
3. **只读容器与低内存红线**：所有新增状态（如每 Turn 的 `toolCallsByCallId` Map）严格限定在单次 `#handleTurn` 闭包内，Turn 结束即随作用域 GC 释放，不写入磁盘、不累积到长生命周期对象。
4. **安全与载荷上限**：
   - `tool_result.summary` 仅从 `type === 'text'` 的 `ContentBlock` 提取，按字符长度截断至最多 300 字符并折叠连续换行/空白，绝不透传图片字节、二进制数据或大体积 JSON。
   - 不在 `reasoning_delta`、`tool_result.summary` 或错误日志中暴露认证头、委托令牌或内部密钥。
5. **OpenAI 工具消息配对不变量**：
   - 出站发往 `/v1/chat/completions` 的 `messages` 中，每条 `role: 'tool'` 消息必须有非空 `tool_call_id` 且能匹配前序某条 `assistant.tool_calls[].id`；任何无法配对的孤儿 `tool` 消息（例如压缩/截断边界产生的残余）必须降级为 `role: 'user'` 文本消息，避免上游 OpenAI 兼容网关返回 `400 Bad Request`。
   - 任何带有非空 `tool_calls` 的 `assistant` 消息，若其后紧跟的 `tool` 消息未能覆盖全部 `tool_call_id`（例如异常中断后被 `TOOL_OUTCOME_UNKNOWN` 补齐前的边界场景），须保证 `tool_calls` 与后续 `tool` 消息一一对应；实际 DSH 恢复机制会补齐 `TOOL_OUTCOME_UNKNOWN` 工具结果，但序列化器仍需做防御性检查，遇到未闭合 `tool_calls` 时回退为纯文本历史而非发送非法 OpenAI 请求体。

---

## 5. 推荐方案与设计细节

### 5.1 `OpenAiCompatibleProxyLlmAdapter`：思考流解析与块状态机

在 `src/plugins/llm-adapters.mjs` 的 `OpenAiCompatibleProxyLlmAdapter.stream` 中，将单文本状态升级为显式三态块管理（`reasoning` / `text` / `tool-call`），确保每次只打开一个非并行文本类 block，且 `blockIndex` 单调递增：

- 新增局部变量：`let fullReasoning = ''`、`let startedReasoning = false`。
- 定义两个辅助关闭动作：
  - `closeReasoning()`：若 `startedReasoning === true`，yield `{ type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: fullReasoning } }`，重置 `startedReasoning = false`、`fullReasoning = ''`。
  - `closeText()`：若 `startedText === true`，yield `{ type: 'block-end', index: textBlockIndex, block: { type: 'text', text: fullText } }`，重置 `startedText = false`、`fullText = ''`。
- 对每条 SSE `delta` 的处理顺序：
  1. **思考增量**：`const reasoningDelta = typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : (typeof delta?.reasoning === 'string' ? delta.reasoning : '')`。若 `reasoningDelta` 非空：
     - 若 `startedText` 为真，先执行 `closeText()`；
     - 若 `!startedReasoning`，分配 `reasoningBlockIndex = nextBlockIndex++`，设置 `startedReasoning = true`，yield `{ type: 'block-start', index: reasoningBlockIndex, blockType: 'reasoning' }`；
     - `fullReasoning += reasoningDelta`，yield `{ type: 'reasoning-delta', index: reasoningBlockIndex, text: reasoningDelta }`。
  2. **正文增量**：若 `delta?.content` 非空：
     - 若 `startedReasoning` 为真，先执行 `closeReasoning()`；
     - 若 `!startedText`，分配 `textBlockIndex = nextBlockIndex++`，设置 `startedText = true`，yield `{ type: 'block-start', index: textBlockIndex, blockType: 'text' }`；
     - `fullText += delta.content`，yield `{ type: 'text-delta', index: textBlockIndex, text: delta.content }`。
  3. **工具调用增量**：若 `Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0`：
     - 先执行 `closeReasoning()` 与 `closeText()`；
     - 保持现有按 `tc.index` 归并 `toolCallsByIndex` 的逻辑不变。
- 流结束时：依次执行 `closeReasoning()`、`closeText()`，再闭合所有 `toolCallsByIndex`，最后 yield `usage` 与 `finish`。
- **选择该方案的理由**：与 `@deepseek-ai/dsh-llm` 的 `assembler.js`（要求 `block-start` / `*-delta` / `block-end` 严格按 `index` 成对闭合）100% 对齐，且能正确处理交错输出的 `reasoning → text`、`reasoning → tool-call` 以及多段 `reasoning` 场景。

### 5.2 `toOpenAiMessages(messages)`：结构化工具历史无损序列化

将 `src/plugins/llm-adapters.mjs` 中的逐条 `options.messages.map(toOpenAiMessage)` 替换为整列转换函数 `toOpenAiMessages(messages)`：

1. **提取规则**：
   - `role === 'system' || role === 'developer'`：合并 `type === 'text'` 块，输出 `{ role: 'system', content: text }`（空文本跳过或按原逻辑保留，与现有行为一致）。
   - `role === 'user'`：合并 `type === 'text'` 块，输出 `{ role: 'user', content: text }`。
   - `role === 'assistant'`：
     - 合并 `type === 'text'` 块为 `text`（注意：**不**把 `reasoning` 块拼入 `content`，避免污染正文或重复计费）；
     - 提取所有 `type === 'tool-call'` 块映射为：
       ```js
       {
         id: String(b.id),
         type: 'function',
         function: { name: String(b.name), arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}) },
       }
       ```
     - 若 `toolCalls.length > 0`，输出 `{ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: toolCalls }`，并将每个 `id → name` 写入 `callNameById`；否则输出 `{ role: 'assistant', content: text }`。
   - `role === 'tool'`：
     - 提取 `callId = String(msg.toolCallId ?? msg.source?.callId ?? '').trim()`；
     - 合并 `type === 'text'` 块为 `text`；
     - 若 `callId` 非空且存在于 `pendingCallIds`（当前紧邻前序 `assistant.tool_calls` 待回答集合），输出 `{ role: 'tool', tool_call_id: callId, ...(name ? { name } : {}), content: text }` 并从 `pendingCallIds` 移除；
     - 否则（孤儿 `tool` 消息）降级为 `{ role: 'user', content: `[tool_result${name ? ` ${name}` : ''}] ${text}` }`。
2. **防御性配对闭合**：
   - 在遇到下一条非 `tool` 消息或数组末尾时，若 `pendingCallIds` 仍非空（意味着某条历史 `assistant.tool_calls` 缺失部分 `tool` 结果），自动回退该条 `assistant` 消息去掉 `tool_calls`（将工具调用摘要并入文本）并将已输出的配对 `tool` 消息降级为 `user` 文本，保证任何情况下发给上游 OpenAI 兼容网关的请求体都 100% 合法。
- **为什么不采用简单直传不做配对校验**：在会话压缩（`compaction`）或异常恢复边界，截断窗口可能恰好切在 `assistant(tool_calls)` 与 `tool(result)` 之间；防御性校验成本仅 ~20 行纯函数逻辑，却能彻底避免上游网关 `400 invalid tool_call_id` 导致整轮崩溃。

### 5.3 `CloudHttpWorker`：转发 `reasoning_delta`、修复 `tool_result.callId` 并补齐摘要与耗时

在 `src/plugins/http-worker.mjs` 的 `#handleTurn` 中：

1. **转发 `reasoning_delta`**：
   ```js
   const offStream = this.ctx.on('agent/assistant-stream', ({ agent: src, frame }) => {
     if (src.id !== sessionId) return
     if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
       writeFrame({ type: 'text_delta', delta: frame.chunk.text })
     } else if (frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta') {
       writeFrame({ type: 'reasoning_delta', delta: frame.chunk.text })
     }
   })
   ```
2. **关联 `tool_call` 与 `tool_result`**：
   - 在单次 Turn 闭包内声明 `const activeToolCalls = new Map()`（`callId -> { name, startedAtMs }`）。
   - `event.type === 'tool/call'` 时：
     - 记录 `activeToolCalls.set(String(event.data.callId), { name: event.data.name, startedAtMs: Date.now() })`；
     - 保持写出 `{ type: 'tool_call', seq: event.seq, callId: event.data.callId, name: event.data.name, args: event.data.arguments }`。
   - `event.type === 'tool/result'` 时：
     - 精确读取 `const callId = event.data.message?.toolCallId ?? event.data.message?.source?.callId ?? event.data.message?.callId ?? ''`；
     - 查询并删除 `const meta = activeToolCalls.get(String(callId)); activeToolCalls.delete(String(callId))`；
     - 计算 `const durationMs = meta ? Math.max(0, Date.now() - meta.startedAtMs) : undefined`；
     - 调用纯函数 `summarizeToolResultContent(event.data.message?.content, event.data.error, 300)`：提取所有 `b.type === 'text'` 块，折叠连续空白为单空格并 `trim()`；若提取结果为空且 `event.data.error` 存在，回退取 `event.data.error.reason || event.data.error.code`；超过 300 字符时截断为 `299 字符 + '…'`；
     - 写出：
       ```js
       writeFrame({
         type: 'tool_result',
         seq: event.seq,
         callId: String(callId),
         ...(meta?.name ? { name: meta.name } : {}),
         isError: event.data.message?.isError === true,
         ...(durationMs !== undefined ? { durationMs } : {}),
         ...(summary ? { summary } : {}),
       })
       ```

### 5.4 `ScriptedDemoLlmAdapter`：新增离线 `[reasoning]` 确定性钩子

- 在 `src/plugins/llm-adapters.mjs` 的 `ScriptedDemoLlmAdapter.stream` 中，当用户消息包含 `[reasoning]` 或 `[reasoning:<custom>]` 时（且 `!hasToolResult`）：
  - 维护递增 `let nextBlockIndex = 0`：先以 `const rIdx = nextBlockIndex++` 流式 yield `block-start (blockType: 'reasoning')` → 分片 `reasoning-delta` → `block-end (reasoning)`；
  - 随后在紧接着的 `text`（或 `tool-call`）输出路径中使用 `const blockIndex = nextBlockIndex++`（**严禁复用硬编码 `index: 0`**，避免与 `@deepseek-ai/dsh-llm` `assembler` 按 `index` 建块冲突）。
- 在 `docs/cloud-demo-test-hooks.md` 中补充该钩子说明，供任意控制面零密钥联调。

---

## 6. 实施步骤（按依赖顺序）

| 步骤 | 目标文件与代码锚点 | 具体改动 | 退出条件 |
|---|---|---|---|
| **Step 1** | `src/plugins/llm-adapters.mjs`（`OpenAiCompatibleProxyLlmAdapter.stream`、`toOpenAiMessages`、`ScriptedDemoLlmAdapter.stream`） | 1. 导出纯函数 `toOpenAiMessages` 支持结构化 `assistant.tool_calls` 与 `tool.tool_call_id` + 孤儿/未闭合防御降级<br>2. 在 `OpenAiCompatibleProxyLlmAdapter.stream` 中补齐 `reasoning_content` / `reasoning` 解析与 `reasoning` block 开关状态机<br>3. 在 `ScriptedDemoLlmAdapter.stream` 中增加 `[reasoning]` 钩子 | `node --test src/test/llm-adapters.test.mjs` 新增与既有测试全部通过 |
| **Step 2** | `src/plugins/http-worker.mjs`（`CloudHttpWorker.#handleTurn`、`summarizeToolResultContent`） | 1. `offStream` 增加 `reasoning-delta` → `reasoning_delta` 帧转发<br>2. `offSessionEvent` 修复 `tool/result` 读取 `toolCallId`（兜底 `source.callId`）<br>3. 维护每 Turn `activeToolCalls` Map，在 `tool_result` 帧输出 `callId`、`name`、`isError`、`durationMs`、`summary`（≤ 300 字符纯文本） | `node --test src/test/worker-smoke.test.mjs` 与 `src/test/up-hardening.test.mjs` 全部通过 |
| **Step 3** | `src/test/llm-adapters.test.mjs`、`src/test/worker-smoke.test.mjs` | 补齐第 7 节验证计划中的全部红绿单测与真实 DSH 内核集成测试 | `npm test` 全部 6 个测试文件零失败 |
| **Step 4** | `docs/SPI-CONTRACT.md`、`docs/cloud-demo-test-hooks.md` | 更新 §1.2 NDJSON 帧格式（新增 `reasoning_delta`，更新 `tool_result` 字段说明）、§2.2 LLM 代理思考字段与结构化工具历史约定、以及 `[reasoning]` 测试钩子文档 | 文档与代码实现逐字段一致；`npm run verify:docker` 通过 |

---

## 7. 验证计划

### 7.1 单元测试（`src/test/llm-adapters.test.mjs`）

1. **思考流解析（红→绿）**：Mock LLM Proxy 返回分片 `delta.reasoning_content` → `delta.content` → `[DONE]`，断言 adapter 依次产出 `block-start(reasoning)` → 多个 `reasoning-delta` → `block-end(reasoning)` → `block-start(text)` → `text-delta` → `block-end(text)`；同时覆盖 `delta.reasoning` 别名与 `reasoning → tool_calls` 切换场景。
2. **结构化工具历史序列化（红→绿）**：构造包含 `system`、`user`、`assistant(text + tool-call)`、`tool(toolCallId + content)` 的完整历史，断言 `toOpenAiMessages` 产出的请求体包含标准 `assistant.tool_calls` 与配对的 `tool.tool_call_id` / `name`，且不包含 `reasoning` 块。
3. **孤儿/未闭合工具历史防御**：构造缺失对应 `assistant.tool_calls` 的孤儿 `tool` 消息，以及缺失 `tool` 结果的未闭合 `assistant.tool_calls`，断言 `toOpenAiMessages` 安全降级为合法 OpenAI 请求体且无悬空 `tool_call_id`。
4. **中止取消穿透**：Mock LLM Proxy 在推送 1 个 chunk 后挂起，触发 `AbortController.abort()`，断言 `stream()` 迅速抛出 `AbortError` 且不泄漏未决 Promise。

### 7.2 真实 DSH 内核集成测试（`src/test/worker-smoke.test.mjs`）

1. **端到端思考流 NDJSON**：通过 `cloud-proxy`（Mock SSE 返回 `reasoning_content` + `content`）及 `cloud-demo`（`[reasoning]` 钩子）触发 `POST /internal/v1/turns`，断言 NDJSON 帧中先出现多条 `reasoning_delta` 再出现 `text_delta`，最终以 `turn_ended` 收尾。
2. **`tool_result` 精确关联与摘要（红→绿）**：执行真实工具调用（如 `load_skill` / `vfs_read` / MCP 工具），断言 `tool_result.callId` 非空且与前置 `tool_call.callId` 严格相等、`name` 与 `tool_call.name` 一致、`durationMs` 为非负整数、`summary` 非空且长度 ≤ 300。
3. **多步工具调用结构化往返**：Mock `cloud-proxy` 第一轮返回 `tool_calls`，Worker 执行真实工具后发起第二轮 LLM 请求，断言第二轮请求体 `messages` 中包含结构化 `assistant.tool_calls` 与配对的 `tool.tool_call_id`。
4. **既有回归**：全量运行 `npm test` 确认 6 组测试文件无回归。

### 7.3 容器交付门禁

```bash
npm run link:runtime
npm test
npm run verify:docker
```

确保在 `--read-only` + `--memory 512m` 容器下探活与 metrics 通过，并按需通过 `bash scripts/release.sh <version>` 产出新版本镜像。

---

## 8. 发布与恢复

- **兼容窗口**：本改动为纯增量协议扩展（新增 `reasoning_delta` 帧，修复 `tool_result.callId` 并新增可选字段 `name`/`durationMs`/`summary`），**无需控制面与 Worker 同步停机切换**。可先发布新版本 `dsh-cloud-worker` 镜像，既有控制面不受影响；控制面升级后自动消费新字段。
- **回退方式**：若升级后发现异常，直接将容器镜像 tag 回退至前一版本即可，无任何持久化 schema 变更或不可逆数据迁移。
- **可观测性**：既有 `/internal/v1/health` 与 `/internal/v1/metrics` 保持不变；NDJSON 帧结构清晰，控制面可在 debug 日志中直接观察 `reasoning_delta` 与 `tool_result` 耗时分布。

---

## 9. 遗留事项（不阻断本次实施）

| 事项 | 影响 | 推荐默认 | 重新评估触发条件 |
|---|---|---|---|
| `usage.reasoningTokens` 聚合上报 | `turn_ended.usage` 当前汇总 `inputTokens`/`outputTokens`/`totalTokens`/`steps`/`toolCalls`，尚未单独拆分 `reasoningTokens` | 本次保持既有 `usage` 结构，不强依赖各上游网关对 `completion_tokens_details.reasoning_tokens` 的非统一字段 | 当控制面计费账本需要按思考 Token 单独定价或展示时再扩展 |
| `tool_call` 参数流式增量（`tool_call_delta`） | 当前 `tool_call` 帧在参数 JSON 完整产出并进入 `session/event` 后一次性下发 | 保持现有 `tool_call` 语义（完整 `args`），避免前端解析半截非法 JSON | 当单次工具参数极大（如数千字文本写入）且需要实时展示参数生成进度时再评估 |
| `POST /internal/v1/turns` 的 `reasoningMode` / `reasoningEffort` 透传 | 当前控制面已通过 `model` / 内部 LLM 代理策略决定上游思考开关，Worker 未单独透传 `reasoning_effort` | 本次不新增请求体字段，保持控制面 LLM 代理作为思考强度路由的单一权威 | 当同一 `model` ID 需按单轮请求动态切换思考强度且控制面无法自行感知时再增加可选透传 |
