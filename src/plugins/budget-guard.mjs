/**
 * Per-agent cooperative turn-budget guard for DSH AgentLoop.
 *
 * Reads the current Turn's budget dynamically from `budgetRef.current` so reused
 * live AgentHandles honor each Turn's configured `maxSteps` and `maxToolCalls`.
 */

export const name = 'dsh-cloud-budget-guard'

export function installAgentBudgetGuard(agentCtx, budgetRef) {
  let activeTurn = -1
  let toolCallsInTurn = 0

  const resolveLimits = () => {
    const b = budgetRef?.current ?? {}
    return {
      maxSteps: Number.isInteger(b.maxSteps) && b.maxSteps > 0 ? b.maxSteps : 12,
      maxToolCalls: Number.isInteger(b.maxToolCalls) && b.maxToolCalls > 0 ? b.maxToolCalls : 24,
    }
  }

  const offPreStep = agentCtx.on('agent/pre-step', async (payload, next) => {
    const { maxSteps } = resolveLimits()
    if (payload.turn !== activeTurn) {
      activeTurn = payload.turn
      toolCallsInTurn = 0
    }
    if (payload.step > maxSteps) {
      return { kind: 'reject' }
    }
    return next()
  })

  const offPreTool = agentCtx.on('tools/pre-execute', async (exec, next) => {
    const { maxToolCalls } = resolveLimits()
    toolCallsInTurn += 1
    if (toolCallsInTurn > maxToolCalls) {
      return {
        kind: 'deny',
        reason: `Turn tool-call budget exceeded (${maxToolCalls}). Summarize current findings for the user.`,
        info: { name: 'BudgetExceededError', code: 'BUDGET_EXCEEDED' },
      }
    }
    return next()
  })

  return () => {
    offPreStep()
    offPreTool()
  }
}
