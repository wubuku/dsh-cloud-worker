/**
 * Per-agent cooperative turn-budget guard for DSH AgentLoop.
 *
 * Reads the current Turn's budget dynamically from `budgetRef.current` so reused
 * live AgentHandles honor each Turn's configured `maxSteps`, `maxToolCalls`,
 * `maxToolResultChars`, `maxTotalToolResultChars`, and optional
 * `finalConvergenceOnBudgetExhausted`.
 */

import { MessageId } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-cloud-budget-guard'

export const DEFAULT_CONVERGENCE_PROMPT =
  'Tool/step budget is now exhausted. Do NOT call any more tools. ' +
  'Synthesize all gathered evidence and return your final answer directly in the required format.'

export function truncateToolText(text, maxChars) {
  if (typeof text !== 'string') return ''
  if (!Number.isInteger(maxChars) || maxChars <= 0 || text.length <= maxChars) {
    return text
  }
  const suffix = `\n...[truncated to ${maxChars} chars]`
  const keep = Math.max(0, maxChars - suffix.length)
  return `${text.slice(0, keep)}${suffix}`
}

export function installAgentBudgetGuard(agentCtx, budgetRef, convergenceRef = null, sessionId = null) {
  let activeTurn = -1
  let toolCallsInTurn = 0
  let totalToolResultCharsInTurn = 0
  let convergenceTriggeredInTurn = false

  const resolveLimits = () => {
    const b = budgetRef?.current ?? {}
    return {
      maxSteps: Number.isInteger(b.maxSteps) && b.maxSteps > 0 ? b.maxSteps : 12,
      maxToolCalls: Number.isInteger(b.maxToolCalls) && b.maxToolCalls > 0 ? b.maxToolCalls : 24,
      maxToolResultChars: Number.isInteger(b.maxToolResultChars) && b.maxToolResultChars > 0
        ? b.maxToolResultChars
        : 0,
      maxTotalToolResultChars: Number.isInteger(b.maxTotalToolResultChars) && b.maxTotalToolResultChars > 0
        ? b.maxTotalToolResultChars
        : 0,
      finalConvergenceOnBudgetExhausted: b.finalConvergenceOnBudgetExhausted === true,
      convergencePrompt: typeof b.convergencePrompt === 'string' && b.convergencePrompt.trim().length > 0
        ? b.convergencePrompt.trim()
        : DEFAULT_CONVERGENCE_PROMPT,
    }
  }

  const isToolBudgetExhausted = (limits) => {
    if (toolCallsInTurn >= limits.maxToolCalls) return true
    if (limits.maxTotalToolResultChars > 0 && totalToolResultCharsInTurn >= limits.maxTotalToolResultChars) {
      return true
    }
    return false
  }

  const offSessionEvent = agentCtx.on('session/event', (session, event) => {
    if (sessionId && session?.id !== sessionId) return
    if (event?.type !== 'tool/result') return
    const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
    for (const b of blocks) {
      if (b?.type === 'text' && typeof b.text === 'string') {
        totalToolResultCharsInTurn += b.text.length
      }
    }
  })

  const offPreStep = agentCtx.on('agent/pre-step', async (payload, next) => {
    const limits = resolveLimits()
    if (payload.turn !== activeTurn) {
      activeTurn = payload.turn
      toolCallsInTurn = 0
      totalToolResultCharsInTurn = 0
      convergenceTriggeredInTurn = false
      if (convergenceRef) convergenceRef.current = false
    }

    if (payload.step > limits.maxSteps) {
      if (convergenceRef) convergenceRef.current = false
      return { kind: 'reject' }
    }

    if (limits.finalConvergenceOnBudgetExhausted) {
      if (convergenceTriggeredInTurn) {
        if (convergenceRef) convergenceRef.current = false
        return { kind: 'reject' }
      }
      const isFinalAllowedStep = payload.step === limits.maxSteps
      const exhausted = isToolBudgetExhausted(limits)
      if ((isFinalAllowedStep && payload.step > 1) || exhausted) {
        convergenceTriggeredInTurn = true
        if (convergenceRef) convergenceRef.current = true
        const decision = await next()
        if (decision?.kind === 'enter') {
          const convergenceMsg = {
            id: MessageId(randomUUID()),
            role: 'user',
            content: [{ type: 'text', text: `<FINAL_ANSWER_REMINDER>\n${limits.convergencePrompt}\n</FINAL_ANSWER_REMINDER>` }],
            source: { kind: 'user' },
          }
          return {
            ...decision,
            messages: [...(decision.messages ?? []), convergenceMsg],
          }
        }
        return decision
      }
    }

    if (convergenceRef) convergenceRef.current = false
    return next()
  })

  const offPreTool = agentCtx.on('tools/pre-execute', async (_exec, next) => {
    const limits = resolveLimits()
    if (convergenceTriggeredInTurn) {
      return {
        kind: 'deny',
        reason: 'Final convergence step in progress; tool calls are disabled. Return your final answer directly.',
        info: { name: 'BudgetExceededError', code: 'BUDGET_EXCEEDED' },
      }
    }
    if (limits.maxTotalToolResultChars > 0 && totalToolResultCharsInTurn >= limits.maxTotalToolResultChars) {
      return {
        kind: 'deny',
        reason: `Turn tool-result character budget exceeded (${limits.maxTotalToolResultChars}). Summarize current findings for the user.`,
        info: { name: 'BudgetExceededError', code: 'BUDGET_EXCEEDED' },
      }
    }
    toolCallsInTurn += 1
    if (toolCallsInTurn > limits.maxToolCalls) {
      return {
        kind: 'deny',
        reason: `Turn tool-call budget exceeded (${limits.maxToolCalls}). Summarize current findings for the user.`,
        info: { name: 'BudgetExceededError', code: 'BUDGET_EXCEEDED' },
      }
    }
    return next()
  })

  return () => {
    offSessionEvent()
    offPreStep()
    offPreTool()
  }
}
