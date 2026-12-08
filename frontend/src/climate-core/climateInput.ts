/** Physical world input shared by the fast and EPS adapters. */
export interface ClimateInput {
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
  legacySubPlanetWarmingK: number
}

export const secondsPerClimateDay = 86_400
