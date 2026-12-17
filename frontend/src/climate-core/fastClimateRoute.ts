import { legacyRadiationBlocker, secondsPerClimateDay, type ClimateInput } from './climateInput.ts'
import { rotationGravityWaveSpeedMs } from './rotationHeatAdjustment.ts'

export const fastClimateRouteVersion = 3
export const dailyDaylightLimitDays = 4.1
const turn = 2 * Math.PI
const tolerance = 1e-8

type FastClimateWarning = 'climate_fast_orbit_approximation' | 'climate_fast_radiation_approximation'
  | 'climate_fast_epoch_approximation' | 'climate_fast_convergence_approximation'

export type FastClimateRoute = {
  mode: 'daily-mean' | 'daily-with-daylight' | 'fixed-star' | 'moving-star'
  warning?: FastClimateWarning
}
  | { reason: string }

/** Choose the public fast model from its effective physical input. */
export function resolveFastClimateRoute(input: ClimateInput): FastClimateRoute {
  const legacy = legacyRadiationBlocker(input)
  if (legacy) return { reason: legacy }
  const { rotationPeriodS, orbitalPeriodS, eccentricity: e, obliquityDeg } = input
  if (input.version !== 1 || ![rotationPeriodS, orbitalPeriodS, input.stellarTemperatureK, input.stellarFluxWPerM2,
    input.radiusM, input.gravityMPerS2, input.seaLevelPressurePa].every(x => Number.isFinite(x) && x > 0)
    || !(e >= 0 && e < 1) || !(obliquityDeg >= 0 && obliquityDeg <= 180)) {
    return { reason: 'climate_invalid_forcing' }
  }
  const tilt = Math.PI * obliquityDeg / 180
  const projection = Math.cos(tilt)
  const spin = turn / rotationPeriodS
  const orbit = turn / orbitalPeriodS
  const coplanar = e <= tolerance && Math.abs(Math.sin(tilt)) <= tolerance
  const fixed = coplanar && projection > 0 && Math.abs(spin / orbit - 1) <= tolerance
  if (input.co2MoleFraction === 0) return { reason: 'fast_zero_co2' }
  if (!fixed && projection > 0) {
    const apparentRate = orbit * Math.sqrt(1 - e * e) / ((1 - e) ** 2 * projection)
    const solarDay = spin > apparentRate ? turn / (spin - apparentRate) : Infinity
    if (solarDay <= 1.01 * secondsPerClimateDay && rotationPeriodS <= secondsPerClimateDay) return { mode: 'daily-mean' }
    if (solarDay <= dailyDaylightLimitDays * secondsPerClimateDay && solarDay < orbitalPeriodS / 20) {
      return { mode: 'daily-with-daylight' }
    }
  }

  const weakRotation = 2 * spin * input.radiusM <= rotationGravityWaveSpeedMs(.7 * input.stellarFluxWPerM2 / 4)
  if (!fixed && !(coplanar && projection < 0 && weakRotation)) {
    return { mode: 'daily-mean', warning: 'climate_fast_orbit_approximation' }
  }
  if (input.backgroundAtmosphere === 'other' || Math.round(input.seaLevelPressurePa) !== 101325
    || (input.co2MoleFraction !== null && Math.round(input.co2MoleFraction * 1e6) !== 362)) {
    return { mode: 'daily-mean', warning: 'climate_fast_radiation_approximation' }
  }
  const mode = fixed ? 'fixed-star' : 'moving-star'
  if (input.substellarLongitudeAtEpochDeg == null || !Number.isFinite(input.substellarLongitudeAtEpochDeg)
    || Math.abs(input.substellarLongitudeAtEpochDeg) > 180) {
    return { mode, warning: 'climate_fast_epoch_approximation' }
  }
  return { mode }
}
