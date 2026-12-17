import policy from '../../../src/dreamulator/climate_support.json'
import { legacyRadiationBlocker, type ClimateInput } from '../climate-core/climateInput'
import { resolveFastClimateRoute } from '../climate-core/fastClimateRoute'

/** Check the spin against the orbit receiving starlight, including for moons. */
export function stellarSynchronizationBlocker(rotationDays: number, stellarYearDays: number) {
  if (![rotationDays, stellarYearDays].every(value => Number.isFinite(value) && value > 0)) {
    return 'climate_invalid_period'
  }
  if (Math.abs(rotationDays / stellarYearDays - 1) <= policy.stellarSyncRelativeTolerance) {
    return 'climate_stellar_synchronous'
  }
  return null
}

/** Report inputs that prevent the fast core from starting at all. */
export function fastClimateBlocker(rotationDays: number, stellarYearDays: number, co2?: number | null,
  input?: ClimateInput, obliquityDeg?: number) {
  if (input && input.version === 1) {
    const route = resolveFastClimateRoute({ ...input, rotationPeriodS: rotationDays * 86400,
      obliquityDeg: obliquityDeg ?? input.obliquityDeg })
    return 'reason' in route ? route.reason : null
  }
  if (![rotationDays, stellarYearDays].every(value => Number.isFinite(value) && value > 0)) return 'climate_invalid_period'
  return legacyRadiationBlocker(input) ?? (co2 === 0 ? 'fast_zero_co2' : null)
}
