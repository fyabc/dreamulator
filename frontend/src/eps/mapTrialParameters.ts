import { surfaceKeys, surfaceDefaults, validSurface, type SurfaceSettings } from './surfaceSettings'
import { epsSpecs } from '../api/parameterRegistry'
import type { ClimateTrialParameters } from '../api/climateTrials'
import { stellarSynchronizationBlocker } from '../api/climateSupport'
import { secondsPerClimateDay } from '../climate-core/climateInput'
import { epsForcingWithTrialParameters, type EpsMapForcing } from './mapForcing'
import type { EpsMapEnvironment } from './mapSurface'
import { defaultStockMapTimestepMinutes, validStockMapTimestep, type StockMapTimestepMinutes } from './stockMapCalendar'

export type EpsTrialValues = ClimateTrialParameters & SurfaceSettings & {
  radiusKm: number
  gravityMPerS2: number
  seaLevelPressureHpa: number
  co2Ppm: number
} & Omit<EpsMapForcing, 'rotationPeriodDays' | 'obliquityDeg' | 'seaLevelPressurePa' | 'co2MoleFraction'
  | 'epsSurface' | 'dryComposition' | 'co2AssumedZero' | 'legacyRadiationBlocker'>

export type TrialOverrides = Partial<Record<keyof EpsTrialValues, number | null>>

export interface TrialField<Key extends keyof EpsTrialValues = keyof EpsTrialValues> {
  key: Key
  min: number
  max?: number
  exclusiveMin?: true
  exclusiveMax?: true
}

export const spinTrialFields = [
  { key: 'axial_tilt_deg', min: 0, max: 180 },
  { key: 'rotation_period_days', min: 0, exclusiveMin: true },
] as const satisfies readonly TrialField[]

const surfaceFields = epsSpecs.map(({ range }, i) => ({
  key: surfaceKeys[i], min: range.minimum, max: range.maximum,
}))

export const epsTrialFields = {
  surface: surfaceFields.slice(0, 4),
  advancedSurface: surfaceFields.slice(4),
  planet: [
    { key: 'radiusKm', min: 0, exclusiveMin: true },
    { key: 'gravityMPerS2', min: 0, exclusiveMin: true },
  ],
  star: [{ key: 'stellarFluxWPerM2', min: 0, exclusiveMin: true }],
  orbit: [
    spinTrialFields[0],
    spinTrialFields[1],
    { key: 'orbitalPeriodDays', min: 0, exclusiveMin: true },
    { key: 'eccentricity', min: 0, max: 1, exclusiveMax: true },
    { key: 'periapsisSolarLongitudeDeg', min: 0, max: 360 },
    { key: 'epochMeanAnomalyDeg', min: 0, max: 360 },
  ],
  atmosphere: [
    { key: 'seaLevelPressureHpa', min: 0, exclusiveMin: true },
    { key: 'co2Ppm', min: 0, max: 1_000_000 },
  ],
} satisfies Record<string, readonly TrialField[]>

/** Read the effective branch values in units used by the parameter controls. */
export function epsTrialDefaults({ radiusM, gravityMPerS2, forcing }: EpsMapEnvironment): EpsTrialValues {
  return {
    ...(forcing.epsSurface ?? surfaceDefaults),
    radiusKm: radiusM / 1000, gravityMPerS2,
    axial_tilt_deg: forcing.obliquityDeg, rotation_period_days: forcing.rotationPeriodDays,
    orbitalPeriodDays: forcing.orbitalPeriodDays, eccentricity: forcing.eccentricity,
    periapsisSolarLongitudeDeg: forcing.periapsisSolarLongitudeDeg, epochMeanAnomalyDeg: forcing.epochMeanAnomalyDeg,
    stellarFluxWPerM2: forcing.stellarFluxWPerM2, seaLevelPressureHpa: forcing.seaLevelPressurePa / 100,
    co2Ppm: Number((forcing.co2MoleFraction * 1e6).toPrecision(15)),
  }
}

/** Apply only edited values so untouched branch inputs keep their original precision. */
export function epsTrialEnvironment(world: EpsMapEnvironment, overrides: TrialOverrides): EpsMapEnvironment {
  const forcing = epsForcingWithTrialParameters(world.forcing, applyTrialOverrides({
    axial_tilt_deg: world.forcing.obliquityDeg, rotation_period_days: world.forcing.rotationPeriodDays,
  }, overrides))
  for (const key of ['orbitalPeriodDays', 'stellarFluxWPerM2', 'eccentricity',
    'periapsisSolarLongitudeDeg', 'epochMeanAnomalyDeg'] as const) {
    if (overrides[key] !== undefined) forcing[key] = overrides[key] ?? NaN
  }
  if (surfaceKeys.some(key => overrides[key] !== undefined)) {
    forcing.epsSurface = applyTrialOverrides(forcing.epsSurface ?? surfaceDefaults, overrides)
  }
  if (overrides.seaLevelPressureHpa !== undefined) forcing.seaLevelPressurePa = (overrides.seaLevelPressureHpa ?? NaN) * 100
  if (overrides.co2Ppm !== undefined) {
    forcing.co2MoleFraction = (overrides.co2Ppm ?? NaN) / 1e6
    delete forcing.co2AssumedZero
  }
  return {
    radiusM: overrides.radiusKm === undefined ? world.radiusM : (overrides.radiusKm ?? NaN) * 1000,
    gravityMPerS2: overrides.gravityMPerS2 === undefined ? world.gravityMPerS2 : overrides.gravityMPerS2 ?? NaN,
    stellarTemperatureK: world.stellarTemperatureK,
    forcing,
  }
}

/** Apply saved edits to the fields an algorithm exposes. A cleared field remains invalid. */
export function applyTrialOverrides<Key extends keyof EpsTrialValues>(
  defaults: Record<Key, number>, overrides: TrialOverrides,
): Record<Key, number> {
  const values = { ...defaults }
  for (const key of Object.keys(defaults) as Key[]) {
    if (overrides[key] !== undefined) values[key] = overrides[key] ?? NaN
  }
  return values
}

/** Check the input's inclusive or exclusive bounds. */
export function validTrialField(value: number, { min, max = Infinity, exclusiveMin, exclusiveMax }: TrialField) {
  return Number.isFinite(value) && (exclusiveMin ? value > min : value >= min) && (exclusiveMax ? value < max : value <= max)
}

/** Reject invalid numbers and unsupported world features before opening a WebGPU run. */
export function epsTrialBlocker(environment: EpsMapEnvironment, timestepMinutes: StockMapTimestepMinutes = defaultStockMapTimestepMinutes) {
  const { forcing } = environment
  const values = epsTrialDefaults(environment)
  const valid = Object.values(epsTrialFields).every(fields => fields.every(field => validTrialField(values[field.key], field)))
  const secondsPerStep = timestepMinutes * 60
  const finiteClock = validStockMapTimestep(timestepMinutes) &&
    [forcing.rotationPeriodDays, forcing.orbitalPeriodDays].every(days => {
      const steps = Math.round(days * secondsPerClimateDay / secondsPerStep)
      return steps >= 1 && Number.isSafeInteger(steps * secondsPerStep)
    })
  if (!valid || !validSurface(values) || !finiteClock || !Number.isFinite(environment.radiusM) || !Number.isFinite(forcing.seaLevelPressurePa)
    || forcing.co2MoleFraction < 0 || forcing.co2MoleFraction > 1) {
    return 'eps_params'
  }
  return stellarSynchronizationBlocker(forcing.rotationPeriodDays, forcing.orbitalPeriodDays)
    ?? forcing.legacyRadiationBlocker ?? null
}
