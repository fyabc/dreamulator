// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { averageClimateGrid } from './climateGrid.ts'
import { referenceCo2MoleFraction } from './orogenGreenhouse.ts'
import { fastGridForcing, solveOrogenGrid, type FastClimateGridRequest } from './orogenGridExchange.ts'
import { orogenEquinoxMonth } from './orogenPlanet.ts'
import { estimateSeasonalDayShortwave, type RotationClimateInput } from './rotationClimatePrototype.ts'
import type { OrogenClimateStage } from './orogenClimate.ts'

const cloudColumns = 36
const seasonCount = 6
const longitudePhases = 12
const turn = 2 * Math.PI
const radiansPerDegree = turn / 360

/** Reduce land area and the land-only height moment from the prepared grid. */
export function reducePreparedClimateLand(surface: Float64Array, columns: number, coarseColumns: number) {
  const points = columns * columns / 2
  const ratio = columns / coarseColumns
  if (surface.length !== 3 * points || !Number.isInteger(ratio) || ratio < 1 || coarseColumns % 2 !== 0) {
    throw new RangeError('The rotation prototype needs an aligned reduction of the prepared world grid')
  }
  const fineLand = surface.subarray(0, points)
  const fineHeight = surface.subarray(points, 2 * points)
  if (fineLand.some(value => !(value >= 0 && value <= 1)) || fineHeight.some(value => !Number.isFinite(value))) {
    throw new RangeError('Invalid land distribution or elevation in the daily cloud grid')
  }
  // Summing the latitude weights in a fully terrestrial footprint can round above one.
  const landFraction = averageClimateGrid(fineLand, columns, ratio).map(value => Math.min(1, value))
  const landHeightMoment = averageClimateGrid(fineHeight.map((value, i) => value * fineLand[i]), columns, ratio)
  const meanLandHeightKm = landHeightMoment.map((value, i) => landFraction[i] > 0 ? value / landFraction[i] : 0)
  return { landFraction, meanLandHeightKm, ratio, points }
}

/** Build the seasonal absorbed-shortwave perturbation from the same grid and orbit as the daily core. */
export function estimateOrogenDaylightAdjustment(request: FastClimateGridRequest, surface: Float64Array) {
  const { columns, climateInput: input } = request
  const { landFraction, meanLandHeightKm, ratio, points } = reducePreparedClimateLand(surface, columns, cloudColumns)
  const periapsis = input.periapsisSolarLongitudeDeg * radiansPerDegree
  const atEquinox = Math.atan2(-Math.sqrt(1 - input.eccentricity ** 2) * Math.sin(periapsis), input.eccentricity + Math.cos(periapsis))
  const meanAtEquinox = atEquinox - input.eccentricity * Math.sin(atEquinox)
  const epoch = input.epochMeanAnomalyDeg === null ? meanAtEquinox : input.epochMeanAnomalyDeg * radiansPerDegree
  const climate: RotationClimateInput = {
    columns: cloudColumns, landFraction, meanLandHeightKm,
    radiusM: input.radiusM, gravityMs2: input.gravityMPerS2, surfacePressurePa: input.seaLevelPressurePa,
    co2MoleFraction: input.co2MoleFraction ?? referenceCo2MoleFraction,
    stellarTemperatureK: input.stellarTemperatureK,
    orbit: { fluxAtSemimajorAxisWPerM2: input.stellarFluxWPerM2, orbitalPeriodS: input.orbitalPeriodS,
      rotationRadPerS: turn / input.rotationPeriodS, eccentricity: input.eccentricity,
      obliquityRad: input.obliquityDeg * radiansPerDegree, periapsisSolarLongitudeRad: periapsis,
      epochMeanAnomalyRad: epoch, epochPrimeMeridianRightAscensionRad: 0 },
  }
  const seasons = Array.from({ length: seasonCount }, (_, season) => {
    const angle = meanAtEquinox + (2 * season - orogenEquinoxMonth) * turn / 12
    const anchorS = (angle - epoch) / turn * input.orbitalPeriodS
    return estimateSeasonalDayShortwave(climate, longitudePhases, anchorS)
  })
  const adjustment = new Float64Array(12 * points)
  let annualMeanWm2 = 0
  for (let month = 0; month < 12; month++) {
    const earlier = seasons[Math.floor(month / 2)]
    const later = seasons[(Math.floor(month / 2) + 1) % seasonCount]
    const nextShare = (month % 2) / 2
    const coarse = earlier.adjustmentWm2.map((value, i) => (1 - nextShare) * value + nextShare * later.adjustmentWm2[i])
    for (let i = 0; i < coarse.length; i++) annualMeanWm2 += earlier.area[i] * coarse[i] / 12
    // Replicate each coarse footprint so its integrated shortwave does not change with resolution.
    for (let row = 0; row < columns / 2; row++) {
      const coarseRow = Math.floor(row / ratio) * cloudColumns
      for (let column = 0; column < columns; column++) {
        adjustment[month * points + row * columns + column] = coarse[coarseRow + Math.floor(column / ratio)]
      }
    }
  }
  return { adjustment, annualMeanWm2, solarDayDays: seasons.map(season => season.solarDayDays) }
}

/** Research entry for a short moving solar day with the standard daily coupling order. */
export function solveOrogenDaylightPrototypeGrid(request: FastClimateGridRequest, surface: Float64Array,
  onStage: (stage: OrogenClimateStage) => void, measureSeasonalHeatLedger = false) {
  const forcing = fastGridForcing(request)
  const start = performance.now()
  const { adjustment, annualMeanWm2, solarDayDays } = estimateOrogenDaylightAdjustment(request, surface)
  const shortwaveSeconds = (performance.now() - start) / 1000
  const result = solveOrogenGrid(forcing, surface, onStage,
    { absorbedShortwaveAdjustmentWm2: adjustment, measureSeasonalHeatLedger })
  return {
    ...result,
    metadata: { ...result.metadata, seconds: result.metadata.seconds + shortwaveSeconds,
      dailyCoreSeconds: result.metadata.seconds, shortwaveSeconds, proposedShortwaveMeanWm2: annualMeanWm2, solarDayDays },
  }
}
