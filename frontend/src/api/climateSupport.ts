import policy from '../../../src/dreamulator/climate_support.json'
import { legacyRadiationBlocker, type ClimateInput } from '../climate-core/climateInput'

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

/** Apply the fast core's orbital and CO₂ restrictions before starting a run. */
export function fastClimateBlocker(rotationDays: number, stellarYearDays: number, co2?: number | null, input?: ClimateInput) {
  return stellarSynchronizationBlocker(rotationDays, stellarYearDays) ??
    legacyRadiationBlocker(input) ?? (co2 === 0 ? 'fast_zero_co2' : null)
}
