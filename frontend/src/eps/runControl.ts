import type { EpsBalance } from './stockMapBalance'

/** The limit is an absolute orbital year. Pausing mid-year cannot reset the budget. */
export type RunPlan = { mode: 'continuous' } | { mode: 'year' | 'balance'; untilYear: number }
export type AutomaticPause = { reason: 'year' | 'balanced' | 'limit'; year: number }
export const continuous: RunPlan = { mode: 'continuous' }

export function validRunPlan(plan: RunPlan, earliest = 1) {
  return plan?.mode === 'continuous' || ((plan?.mode === 'year' || plan?.mode === 'balance') &&
    Number.isSafeInteger(plan.untilYear) && plan.untilYear >= earliest)
}

/** Evaluated by the integrator after closing the year and computing its energy diagnostic. */
export function pauseAtYear(plan: RunPlan, year: number | null, balance: EpsBalance): AutomaticPause | null {
  if (year == null || plan.mode === 'continuous') return null
  if (plan.mode === 'balance' && balance.status === 'balanced') return { reason: 'balanced', year }
  if (year < plan.untilYear) return null
  return { reason: plan.mode === 'year' ? 'year' : 'limit', year }
}

/** At a reached limit, offer one more year. Continuing always takes an explicit action. */
export function nextRunPlan(plan: RunPlan, pause: AutomaticPause | null): RunPlan {
  if (!pause || plan.mode === 'continuous' || plan.untilYear > pause.year) return plan
  return { ...plan, untilYear: pause.year + 1 }
}
