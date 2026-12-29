import type { SurfaceSettings } from './surfaceSettings'
import type { SystemCatalog } from '../api/catalogAdapter'
import type { ClimateTrialParameters } from '../api/climateTrials'
import { legacyRadiationBlocker, secondsPerClimateDay, type ClimateInput, type LegacyRadiationBlocker } from '../climate-core/climateInput.ts'

export const atmospherePa = 101_325
const earthYearDays = 365.25
const earthSolarFluxWPerM2 = 1361

export interface EpsMapForcing {
  rotationPeriodDays: number
  orbitalPeriodDays: number
  stellarFluxWPerM2: number
  eccentricity: number
  obliquityDeg: number
  seaLevelPressurePa: number
  co2MoleFraction: number
  epsSurface?: SurfaceSettings
  dryComposition?: Record<string, number>
  co2AssumedZero?: true
  legacyRadiationBlocker?: LegacyRadiationBlocker
  periapsisSolarLongitudeDeg: number
  epochMeanAnomalyDeg: number
}

/** Apply the session's spin and obliquity without changing the world's forcing. */
export function epsForcingWithTrialParameters(forcing: EpsMapForcing, parameters: ClimateTrialParameters): EpsMapForcing {
  return { ...forcing, rotationPeriodDays: parameters.rotation_period_days, obliquityDeg: parameters.axial_tilt_deg }
}

/** Convert resolved world conditions to the stock EPS preview's forcing. */
export function epsForcingFromClimateInput(input: ClimateInput): EpsMapForcing {
  const legacy = legacyRadiationBlocker(input)
  return {
    rotationPeriodDays: input.rotationPeriodS / secondsPerClimateDay,
    orbitalPeriodDays: input.orbitalPeriodS / secondsPerClimateDay,
    stellarFluxWPerM2: input.stellarFluxWPerM2,
    eccentricity: input.eccentricity,
    obliquityDeg: input.obliquityDeg,
    seaLevelPressurePa: input.seaLevelPressurePa,
    co2MoleFraction: input.co2MoleFraction ?? 0,
    ...(input.co2MoleFraction === null && { co2AssumedZero: true }),
    ...(legacy && { legacyRadiationBlocker: legacy }),
    periapsisSolarLongitudeDeg: input.periapsisSolarLongitudeDeg,
    epochMeanAnomalyDeg: input.epochMeanAnomalyDeg ?? 0,
  }
}

/** Wrap an orbital angle into one revolution. */
function wrapDegrees(angle: number) {
  return ((angle % 360) + 360) % 360
}

/** Resolve the atmosphere of the mapped body and the orbit that receives stellar radiation. */
export function resolveEpsMapForcing(catalog: SystemCatalog | undefined, bodyId: string):
  (EpsMapForcing & { stellarTemperatureK?: number }) | null {
  const bodies = new Map(catalog?.bodies?.map(body => [body.id, body]))
  const target = bodies.get(bodyId)
  if (!target) return null
  let orbiter = target
  const visited = new Set([bodyId])
  while (orbiter.parent_id) {
    const parent = bodies.get(orbiter.parent_id)
    if (!parent) break
    if (visited.has(parent.id)) return null
    visited.add(parent.id)
    orbiter = parent
  }
  const star = catalog?.stars?.find(entry => entry.id === orbiter.parent_id)
  const orbit = catalog?.orbits?.find(entry => entry.body_id === orbiter.id)
  const axisAu = orbiter.orbit?.semi_major_axis_au ?? orbit?.semi_major_axis_au ?? NaN
  const orbitalPeriodDays = orbiter.orbit?.period_days ?? earthYearDays * Math.sqrt(axisAu ** 3 / (star?.mass_sol ?? NaN))
  const stellarFluxWPerM2 = earthSolarFluxWPerM2 * (star?.luminosity_sol ?? NaN) / axisAu ** 2
  const rotationPeriodDays = target.physical?.rotation_period_days ?? NaN
  const obliquityDeg = target.physical?.axial_tilt_deg ?? NaN
  const eccentricity = orbiter.orbit?.eccentricity ?? orbit?.eccentricity ?? 0
  const seaLevelPressurePa = atmospherePa * (target.atmosphere?.surface_pressure_atm ?? NaN)
  const configuredCo2 = target.atmosphere?.composition?.CO2
  const co2MoleFraction = configuredCo2 ?? 0
  if (![axisAu, orbitalPeriodDays, stellarFluxWPerM2, rotationPeriodDays, seaLevelPressurePa].every(
    value => Number.isFinite(value) && value > 0,
  ) || !(obliquityDeg >= 0 && obliquityDeg <= 180) || !(eccentricity >= 0 && eccentricity < 1)
    || !(co2MoleFraction >= 0 && co2MoleFraction <= 1)) return null

  const node = catalog?.orbits?.find(entry => entry.body_id === bodyId)?.longitude_ascending_node_deg
  // A synchronous satellite without an explicit pole uses its own orbit normal.
  const satellitePole = target !== orbiter && target.derived?.tidally_locked && node !== undefined ? node - 90 : undefined
  const pole = target.derived?.spin_axis_ecliptic_longitude_deg ?? satellitePole
  const argument = orbit?.argument_of_periapsis_deg
  const periapsisSolarLongitudeDeg = pole !== undefined && argument !== undefined
    ? wrapDegrees((orbit?.longitude_ascending_node_deg ?? 0) + argument - pole + 270) : 0
  const epochMeanAnomalyDeg = wrapDegrees(orbit?.mean_anomaly_epoch_deg ?? 0)
  if (![periapsisSolarLongitudeDeg, epochMeanAnomalyDeg].every(Number.isFinite)) return null
  return { rotationPeriodDays, orbitalPeriodDays, stellarFluxWPerM2, eccentricity, obliquityDeg,
    seaLevelPressurePa, co2MoleFraction, periapsisSolarLongitudeDeg, epochMeanAnomalyDeg,
    ...(star?.temperature_k && { stellarTemperatureK: star.temperature_k }),
    ...(configuredCo2 == null && { co2AssumedZero: true }),
  }
}

/** Convert the volume fraction to a mass fraction in the stock dry-air background. */
export function epsCo2MassFraction(moleFraction: number, gasConstantJPerKgK: number) {
  const backgroundMolarMass = 8.314462618 / gasConstantJPerKgK
  const carbonDioxideMolarMass = 0.04401
  return moleFraction * carbonDioxideMolarMass
    / ((1 - moleFraction) * backgroundMolarMass + moleFraction * carbonDioxideMolarMass)
}
