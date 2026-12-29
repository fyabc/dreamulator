/** Physical world input shared by the fast and EPS adapters. */
export interface ClimateInput extends LegacyClimateRadiation {
  version: 1
  rotationPeriodS: number
  orbitalPeriodS: number
  stellarFluxWPerM2: number
  stellarTemperatureK: number
  obliquityDeg: number
  eccentricity: number
  radiusM: number
  gravityMPerS2: number
  seaLevelPressurePa: number
  co2MoleFraction: number | null
  periapsisSolarLongitudeDeg: number
  epochMeanAnomalyDeg: number | null
  substellarLongitudeAtEpochDeg?: number | null
  backgroundAtmosphere?: 'other' | null
}

interface LegacyClimateRadiation {
  legacySubPlanetWarmingK: number
}

export function legacyRadiationBlocker(input?: LegacyClimateRadiation | null) {
  if (!input) return null
  if (input.legacySubPlanetWarmingK > 0) return 'climate_legacy_sub_planet'
  return null
}

export type LegacyRadiationBlocker = NonNullable<ReturnType<typeof legacyRadiationBlocker>>

export const secondsPerClimateDay = 86_400
