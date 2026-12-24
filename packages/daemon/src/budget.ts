import type { BudgetSpec } from '../adapters/planner/planner.js'
import { check } from './store.js'

// Recorded Codex turns use 14k to 17k tokens each. The largest plan has eight steps,
// each written and reviewed once, so this stops a runaway without cutting off a normal plan.
const defaultTokens = 300_000

// Codex reports tokens but no price, so a dollar limit could never stop a plan.
export function checkBudget(budget: BudgetSpec | undefined) {
  check(budget?.usd == null, '暂不支持美元上限，模型未返回费用，请改用 TOKEN 上限')
}

/** An explicit null means the user chose no token limit. Only an omitted one is filled in. */
export function withTokenLimit(budget: BudgetSpec | undefined): BudgetSpec {
  check(budget === undefined || (budget && typeof budget === 'object' && !Array.isArray(budget)), 'BAD_BUDGET')
  return budget?.tokens === undefined ? { ...budget, tokens: defaultTokens } : budget
}
