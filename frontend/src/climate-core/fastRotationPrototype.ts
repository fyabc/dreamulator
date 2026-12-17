import { LATENT_HEAT_J_PER_KG } from '../eps/moistColumn.ts'
import { solveEccentricAnomaly } from '../eps/stellarForcing.ts'
import { legacyRadiationBlocker, secondsPerClimateDay, type ClimateInput } from './climateInput.ts'
import { reducePreparedClimateLand, solveOrogenDaylightPrototypeGrid } from './orogenDaylightPrototype.ts'
import { fastGridForcing, solveOrogenGrid, type FastClimateGridRequest } from './orogenGridExchange.ts'
import { referenceCo2MoleFraction } from './orogenGreenhouse.ts'
import { predictRotationDayClouds, solveIceCorrectedRotationDay, solveSynchronousClimate,
  type RotationClimateInput } from './rotationClimatePrototype.ts'
import { rotationGravityWaveSpeedMs } from './rotationHeatAdjustment.ts'
import type { RotationCirculationTrial } from './rotationAscent.ts'
import type { OrogenClimateStage } from './orogenClimate.ts'
import type { OrogenAnnualHeatLedger } from './orogenTemperature.ts'

const turn = 2 * Math.PI
const degreesToRadians = turn / 360
const solarDayS = secondsPerClimateDay
const lockedTolerance = 1e-8
const latentToMmDay = solarDayS / LATENT_HEAT_J_PER_KG
const defaultMovingPhases = 12

export type FastRotationMode = 'daily-mean' | 'daily-with-daylight' | 'fixed-star' | 'moving-star'

export interface FastRotationRequest extends FastClimateGridRequest {
  /** East-positive stellar longitude at the orbital epoch for an explicit stellar map. */
  substellarLongitudeAtEpochDeg?: number
  /** Number of equally spaced solar phases for the moving-star research solve. */
  movingSolarDayPhases?: number
  /** Retain unconverged moving-cycle fields for offline diagnosis. */
  allowUnclosedMovingCycle?: boolean
  /** Use the evolving near-surface humidity for explicit open-water evaporation. */
  useColumnHumidityForMarineEvaporation?: boolean
  /** Allocate only the observed sensible fraction of the combined land exchange when soil evaporation is explicit. */
  separateLandSensibleHeat?: boolean
  /** Reconstruct the temperature at each solar phase centre using the local thermal response. */
  reconstructThermalMidpoints?: boolean
  /** Derive land heat storage from the period of the solar forcing. */
  usePeriodicSoilStorage?: boolean
  /** Use lowest-layer potential temperature for the land sensible flux in the moving cycle. */
  useLowestLayerForLandSensibleHeat?: boolean
  /** Apply Louis stability to the research land sensible flux. */
  useLandSensibleStability?: boolean
  /** Use the validated day-side dry heat flow to carry water on a fixed stellar map. */
  useSynchronousDaylightTransport?: boolean
}

type RotationClock = {
  kind: 'orbital-month'; samples: 12; periodS: number; equinoxSampleIndex: number
} | {
  kind: 'steady'; samples: 1
} | {
  kind: 'solar-day-phase'; samples: number; periodS: number
}

interface RotationBudget {
  atmosphericWaterRelativeError: number | null
  atmosphericWaterResidualMmDay: number | null
  landWaterResidualMmDay: number | null
  globalHeatResidualWm2: number | null
  localHeatResidualWm2: number | null
  heatResidualScope: 'retained-seasonal-harmonics' | 'thermal-cycle'
  omittedForcingRmsWm2?: number
  maxGlobalOmittedForcingWm2?: number
  globalMeanHorizontalHeatSinkWm2?: number
  dailyAnnualHeat?: OrogenAnnualHeatLedger
  maxEvaporationMismatchWm2?: number
  absorbedShortwaveAdjustmentWm2: number | null
  periodicConverged: boolean | null
}

interface RotationMeanEnergy {
  stage: 'daily-radiative-feedback' | 'explicit-column-fluxes'
  absorbedShortwaveWm2: Float64Array
  outgoingLongwaveWm2: Float64Array
  /** Ice-covered fraction of the entire grid cell. */
  seaIceFraction?: Float64Array
  evaporationMmDay: Float64Array
  columnWaterKgM2: Float64Array
}

interface ExplicitWaterCycle {
  evaporationMmDay: Float64Array
  /** Positive when water vapour accumulates during a moving solar phase. */
  vapourStorageMmDay?: Float64Array
}

export interface FastRotationResult {
  mode: FastRotationMode
  climateInput: ClimateInput
  substellarLongitudeAtEpochDeg?: number
  columns: number
  clock: RotationClock
  temperatureKind: 'near-surface-air' | 'surface'
  precipitationKind: 'surface-precipitation' | 'column-condensation'
  temperatureC: Float32Array | Float64Array
  /** Diagnostic contact-air estimate, with a separate stable-layer response. */
  nearSurfaceAirC?: Float64Array
  precipitationMmDay: Float32Array | Float64Array
  seaIceFraction?: Float64Array
  explicitWaterCycle?: ExplicitWaterCycle
  meanEnergy: RotationMeanEnergy
  budget: RotationBudget
  seconds: number
}

/** Select a candidate solver from physical input. Benchmarked climates cover a subset of its domain. */
export function selectFastRotationMode(input: ClimateInput): FastRotationMode {
  if (input.version !== 1 || legacyRadiationBlocker(input)
    || ![input.rotationPeriodS, input.orbitalPeriodS, input.radiusM, input.gravityMPerS2,
      input.seaLevelPressurePa, input.stellarFluxWPerM2].every(value => Number.isFinite(value) && value > 0)
    || !(input.obliquityDeg >= 0 && input.obliquityDeg <= 180) || !(input.eccentricity >= 0 && input.eccentricity < 1)) {
    throw new RangeError('Invalid physical or radiation input for the fast rotation prototype')
  }
  const tilt = input.obliquityDeg * degreesToRadians
  const tiltProjection = Math.cos(tilt)
  const spin = turn / input.rotationPeriodS
  const meanOrbitRate = turn / input.orbitalPeriodS
  const circularCoplanar = input.eccentricity <= lockedTolerance && Math.abs(Math.sin(tilt)) <= lockedTolerance
  if (circularCoplanar && tiltProjection > 0 && Math.abs(spin / meanOrbitRate - 1) <= lockedTolerance) return 'fixed-star'

  // Bound the slowest apparent motion over the entire orbit. A short local
  // solar day at one season alone cannot justify freezing the seasonal geometry.
  if (tiltProjection > 0) {
    const e = input.eccentricity
    const fastestRightAscension = meanOrbitRate * Math.sqrt(1 - e * e) / ((1 - e) ** 2 * tiltProjection)
    const slowestMotion = spin - fastestRightAscension
    const longestSolarDay = slowestMotion > 0 ? turn / slowestMotion : Infinity
    if (longestSolarDay <= 1.01 * solarDayS && input.rotationPeriodS <= solarDayS) return 'daily-mean'
    if (longestSolarDay <= 4.1 * solarDayS && longestSolarDay < input.orbitalPeriodS / 20) return 'daily-with-daylight'
  }

  const waveMs = rotationGravityWaveSpeedMs(.7 * input.stellarFluxWPerM2 / 4)
  if (circularCoplanar && 2 * spin * input.radiusM <= waveMs) return 'moving-star'
  throw new RangeError('Outside the tested daily range or the circular, coplanar weak-rotation approximation')
}

export function prepareExplicitRotation(request: FastRotationRequest, surface: Float64Array, columns: number): RotationClimateInput {
  const { climateInput: input, substellarLongitudeAtEpochDeg } = request
  if (substellarLongitudeAtEpochDeg === undefined || !Number.isFinite(substellarLongitudeAtEpochDeg)) {
    throw new RangeError('Explicit stellar maps require the stellar longitude at the epoch')
  }
  const { landFraction, meanLandHeightKm } = reducePreparedClimateLand(surface, request.columns, columns)
  const tilt = input.obliquityDeg * degreesToRadians
  const periapsis = input.periapsisSolarLongitudeDeg * degreesToRadians
  const epoch = input.epochMeanAnomalyDeg === null ? -periapsis : input.epochMeanAnomalyDeg * degreesToRadians
  const mean = Math.atan2(Math.sin(epoch), Math.cos(epoch))
  const eccentric = solveEccentricAnomaly(mean, input.eccentricity)
  const longitude = periapsis + Math.atan2(Math.sqrt(1 - input.eccentricity ** 2) * Math.sin(eccentric),
    Math.cos(eccentric) - input.eccentricity)
  const rightAscension = Math.atan2(Math.cos(tilt) * Math.sin(longitude), Math.cos(longitude))
  return {
    columns, landFraction, meanLandHeightKm, separateLandSensibleHeat: request.separateLandSensibleHeat,
    useColumnHumidity: request.useSynchronousDaylightTransport || request.useColumnHumidityForMarineEvaporation,
    useSynchronousDaylightTransport: request.useSynchronousDaylightTransport,
    usePeriodicSoilStorage: request.usePeriodicSoilStorage,
    useLowestLayerForLandSensibleHeat: request.useLowestLayerForLandSensibleHeat,
    useLandSensibleStability: request.useLandSensibleStability,
    gravityMs2: input.gravityMPerS2, surfacePressurePa: input.seaLevelPressurePa, radiusM: input.radiusM,
    co2MoleFraction: input.co2MoleFraction ?? referenceCo2MoleFraction,
    stellarTemperatureK: input.stellarTemperatureK,
    orbit: { fluxAtSemimajorAxisWPerM2: input.stellarFluxWPerM2,
      rotationRadPerS: turn / input.rotationPeriodS, orbitalPeriodS: input.orbitalPeriodS,
      obliquityRad: tilt, eccentricity: input.eccentricity, periapsisSolarLongitudeRad: periapsis,
      epochMeanAnomalyRad: epoch, epochPrimeMeridianRightAscensionRad: rightAscension - substellarLongitudeAtEpochDeg * degreesToRadians },
  }
}

function areaMean(field: Float64Array, area: Float64Array) {
  return field.reduce((sum, value, i) => sum + value * area[i], 0)
}

function phaseMean(fields: Float64Array[]) {
  const mean = new Float64Array(fields[0].length)
  for (const phase of fields) {
    for (let i = 0; i < mean.length; i++) mean[i] += phase[i] / fields.length
  }
  return mean
}

function phaseRatesMmDay(fluxesWm2: Float64Array[]) {
  return Float64Array.from(fluxesWm2.flatMap(row => Array.from(row, value => value * latentToMmDay)))
}

/** Use one input and field contract for the four research climates. */
export function solveFastRotationPrototype(request: FastRotationRequest, surface: Float64Array,
  onStage: (stage: OrogenClimateStage) => void = () => {}, lowLevelCirculation?: RotationCirculationTrial): FastRotationResult {
  const start = performance.now()
  const { climateInput, substellarLongitudeAtEpochDeg } = request
  const mode = selectFastRotationMode(climateInput)
  if (mode !== 'moving-star' && (request.allowUnclosedMovingCycle || request.movingSolarDayPhases !== undefined)) {
    throw new RangeError('Moving-cycle options require a moving solar cycle')
  }
  if (request.useSynchronousDaylightTransport && mode !== 'fixed-star') {
    throw new RangeError('Synchronous daylight transport requires a fixed stellar map')
  }
  if (request.useSynchronousDaylightTransport && request.useColumnHumidityForMarineEvaporation === false) {
    throw new RangeError('Synchronous daylight transport requires humidity-dependent marine evaporation')
  }
  if (request.useLandSensibleStability && !request.useLowestLayerForLandSensibleHeat) {
    throw new RangeError('Land sensible stability requires lowest-layer land sensible heat')
  }
  if (request.useLowestLayerForLandSensibleHeat && (mode !== 'moving-star' || request.separateLandSensibleHeat)) {
    throw new RangeError('The lowest-layer land sensible heat trial requires a moving solar cycle with the original exchange coefficient')
  }
  if (request.usePeriodicSoilStorage && mode !== 'moving-star') {
    throw new RangeError('Periodic soil storage requires a moving solar cycle')
  }
  if (request.reconstructThermalMidpoints && mode !== 'moving-star') {
    throw new RangeError('Thermal midpoint reconstruction requires a moving solar cycle')
  }
  if (lowLevelCirculation && mode !== 'fixed-star' && !(mode === 'moving-star' && lowLevelCirculation === 'surface-drag')) {
    throw new RangeError('This circulation trial requires a compatible explicit solar cycle')
  }
  if (mode === 'daily-mean' || mode === 'daily-with-daylight') {
    if (request.separateLandSensibleHeat) throw new RangeError('Separate land sensible heat requires the explicit surface budget')
    if (request.useColumnHumidityForMarineEvaporation) throw new RangeError('Column humidity for marine evaporation requires the explicit surface budget')
    const { columns } = request
    const run = mode === 'daily-with-daylight' ? solveOrogenDaylightPrototypeGrid(request, surface, onStage, true)
      : solveOrogenGrid(fastGridForcing(request), surface, onStage, { measureSeasonalHeatLedger: true })
    const length = 6 * columns ** 2
    const { seasonalHeatLedger: heat, annualHeatLedger, annualEnergy, annualMoisture } = run.diagnostics
    if (!annualEnergy || !annualMoisture) throw new Error('The daily climate did not return its period-mean fields')
    return { mode, climateInput, columns,
      clock: { kind: 'orbital-month', samples: 12, periodS: climateInput.orbitalPeriodS, equinoxSampleIndex: run.metadata.orogenEquinoxMonth },
      temperatureKind: 'near-surface-air', precipitationKind: 'surface-precipitation',
      temperatureC: run.packed.subarray(0, length),
      precipitationMmDay: run.packed.subarray(length, 2 * length).map(value => value * solarDayS / run.metadata.rainMonthSeconds),
      meanEnergy: { stage: 'daily-radiative-feedback', ...annualEnergy, ...annualMoisture },
      budget: { atmosphericWaterRelativeError: Math.max(...run.diagnostics.seasonalWaterBalance.map(value => Math.abs(value - 1))),
        atmosphericWaterResidualMmDay: null, landWaterResidualMmDay: null,
        globalHeatResidualWm2: heat?.maxGlobalResidualWm2 ?? null, localHeatResidualWm2: heat?.maxLocalResidualWm2 ?? null,
        heatResidualScope: 'retained-seasonal-harmonics', omittedForcingRmsWm2: heat?.omittedForcingRmsWm2,
        maxGlobalOmittedForcingWm2: heat?.maxGlobalOmittedForcingWm2,
        globalMeanHorizontalHeatSinkWm2: heat?.globalMeanHorizontalHeatSinkWm2,
        dailyAnnualHeat: annualHeatLedger,
        absorbedShortwaveAdjustmentWm2: run.metadata.appliedShortwaveAdjustmentMeanWm2 ?? null,
        periodicConverged: null },
      seconds: (performance.now() - start) / 1000 }
  }

  const columns = mode === 'fixed-star' ? 72 : 36
  const input = prepareExplicitRotation(request, surface, columns)
  const fields = { mode, climateInput, substellarLongitudeAtEpochDeg, columns,
    temperatureKind: 'surface', precipitationKind: 'column-condensation' } as const
  if (mode === 'fixed-star') {
    const circulation = lowLevelCirculation ?? (request.useSynchronousDaylightTransport
      && input.landFraction.some(value => value > 0) ? 'surface-drag' : undefined)
    const result = solveSynchronousClimate(input, true, true, undefined, circulation)
    const evaporation = areaMean(result.evaporationWm2, result.area)
    const evaporationMmDay = result.evaporationWm2.map(value => value * latentToMmDay)
    return { ...fields, clock: { kind: 'steady', samples: 1 }, temperatureC: result.surfaceC, nearSurfaceAirC: result.nearSurfaceAirC,
      precipitationMmDay: result.condensationWm2.map(value => value * latentToMmDay),
      seaIceFraction: result.seaIceFraction,
      explicitWaterCycle: { evaporationMmDay },
      meanEnergy: { stage: 'explicit-column-fluxes', absorbedShortwaveWm2: result.absorbedWm2,
        outgoingLongwaveWm2: result.outgoingWm2, seaIceFraction: result.seaIceFraction,
        evaporationMmDay, columnWaterKgM2: result.columnWaterKgM2 },
      budget: { atmosphericWaterRelativeError: evaporation > 0 ? Math.abs(result.residualWm2) / evaporation : null,
        atmosphericWaterResidualMmDay: Math.abs(result.residualWm2) * latentToMmDay,
        landWaterResidualMmDay: (result.maxLandWaterResidualWm2 ?? 0) * latentToMmDay,
        globalHeatResidualWm2: Math.abs(result.heatResidualWm2), localHeatResidualWm2: result.maxCellHeatResidualWm2 ?? null,
        ...(result.maxEvaporationMismatchWm2 !== undefined && { maxEvaporationMismatchWm2: result.maxEvaporationMismatchWm2 }),
        heatResidualScope: 'thermal-cycle', absorbedShortwaveAdjustmentWm2: null, periodicConverged: true },
      seconds: (performance.now() - start) / 1000 }
  }

  const movingPhases = request.movingSolarDayPhases ?? defaultMovingPhases
  const useColumnHumidity = request.useColumnHumidityForMarineEvaporation ?? false
  const prediction = predictRotationDayClouds(input, movingPhases, true, useColumnHumidity)
  const result = solveIceCorrectedRotationDay(input, movingPhases, true, 'phase-water', prediction.clouds, true, true,
    false, false, true, useColumnHumidity, lowLevelCirculation === 'surface-drag', false, request.reconstructThermalMidpoints)
  const { condensationWm2, evaporationWm2, outgoingWm2, columnWaterKgM2 } = result
  if (!condensationWm2 || !evaporationWm2 || !outgoingWm2 || !columnWaterKgM2) {
    throw new Error('The moving climate did not return its phase water and fluxes')
  }
  const periodicConverged = Boolean(prediction.converged && result.phaseFeedbackConverged)
  const localHeatResidualWm2 = Math.max(result.maxHeatLedgerResidualWm2, result.maxAirLedgerResidualWm2)
  if (!periodicConverged && !request.allowUnclosedMovingCycle) {
    throw new Error(`The moving climate did not close its heat and water cycle (solar day ${(result.periodS / solarDayS).toFixed(2)} days, maximum local heat residual ${localHeatResidualWm2.toPrecision(3)} W/m²)`)
  }
  const phasesToCentres = (edges: Float64Array[]) =>
    Float64Array.from(edges.flatMap((row, j) => Array.from(row, (value, i) =>
      (value + edges[(j + movingPhases - 1) % movingPhases][i]) / 2)))
  const relativeWaterError = result.heatLedgerByPhaseWm2.map((entry, j) => {
    const evaporation = areaMean(evaporationWm2[j], result.area)
    return evaporation > 0 ? Math.abs(entry.water) / evaporation : 0
  })
  const storageRateScale = solarDayS * movingPhases / result.periodS
  const vapourStorageMmDay = new Float64Array(movingPhases * result.area.length)
  for (const [phase, water] of columnWaterKgM2.entries()) {
    const previous = columnWaterKgM2[(phase + movingPhases - 1) % movingPhases]
    for (let i = 0; i < water.length; i++) {
      vapourStorageMmDay[phase * water.length + i] = (water[i] - previous[i]) * storageRateScale
    }
  }
  const { midpointTemperatures } = result
  return { ...fields, clock: { kind: 'solar-day-phase', samples: movingPhases, periodS: result.periodS },
    temperatureC: midpointTemperatures ? Float64Array.from(midpointTemperatures.flatMap(phase => Array.from(phase.surfaceC)))
      : phasesToCentres(result.surfaceC),
    nearSurfaceAirC: midpointTemperatures ? Float64Array.from(midpointTemperatures.flatMap(phase => Array.from(phase.nearSurfaceAirC)))
      : phasesToCentres(result.nearSurfaceAirC),
    seaIceFraction: phasesToCentres(result.seaIceFraction),
    precipitationMmDay: phaseRatesMmDay(condensationWm2),
    explicitWaterCycle: { evaporationMmDay: phaseRatesMmDay(evaporationWm2), vapourStorageMmDay },
    meanEnergy: { stage: 'explicit-column-fluxes', absorbedShortwaveWm2: phaseMean(result.absorbed),
      outgoingLongwaveWm2: phaseMean(outgoingWm2), seaIceFraction: phaseMean(result.seaIceFraction),
      evaporationMmDay: phaseMean(evaporationWm2).map(value => value * latentToMmDay), columnWaterKgM2: phaseMean(columnWaterKgM2) },
    budget: { atmosphericWaterRelativeError: Math.max(...relativeWaterError),
      atmosphericWaterResidualMmDay: (result.maxWaterCycleResidualWm2 ?? 0) * latentToMmDay,
      landWaterResidualMmDay: (result.maxLandWaterResidualWm2 ?? 0) * latentToMmDay,
      globalHeatResidualWm2: result.maxGlobalHeatLedgerResidualWm2,
      localHeatResidualWm2,
      heatResidualScope: 'thermal-cycle',
      absorbedShortwaveAdjustmentWm2: null, periodicConverged },
    seconds: (performance.now() - start) / 1000 }
}
