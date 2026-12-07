import { expect, it } from 'vitest'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform } from './spectralTransform'
import { createStockAtmosphereEnergy, createStockAtmosphereEnergyBudget } from './stockAtmosphereEnergy'
import { stockMoistHeatCapacityJPerKgK, stockSublimationHeatJPerKg, stockVaporizationHeatJPerKg } from './stockThermodynamics'

const config = HELD_SUAREZ_CONFIG
const transform = createT21SpectralTransform(config.radiusM)
/** Allocate a uniform field on the test's Gaussian grid. */
const field = (value: number) => new Float64Array(transform.grid.points).fill(value)
/** Repeat a fixture value across all sigma layers. */
const layers = <Value>(value: Value) => Array.from({ length: SIGMA_LAYER_COUNT }, () => value)
/** Project a constant grid field to a reference T21 spectrum. */
const spectrum = (value: number) => transform.analyze(field(value))

/** Build a consistent uniform dry and moist spectral state for the energy test. */
function atmosphere(temperatureK: number, humidity = 0, pressurePa = config.referencePressurePa) {
  const zero = spectrum(0)
  return { dry: { logSurfacePressureRatio: spectrum(Math.log(pressurePa / config.referencePressurePa)),
    layers: layers({ temperatureAnomalyK: spectrum(temperatureK - config.referenceTemperatureK), vorticity: zero, divergence: zero }) },
  vapor: layers(spectrum(humidity * pressurePa / config.referencePressurePa)) }
}

/** Pair the current and previous-filtered dry and vapor time levels. */
function history(current: ReturnType<typeof atmosphere>, previousFiltered: ReturnType<typeof atmosphere>) {
  return { dry: { current: current.dry, previousFiltered: previousFiltered.dry },
    vapor: { current: current.vapor, previousFiltered: previousFiltered.vapor } }
}

it('measures moisture, terrain and sensible energy using the actual column pressure', () => {
  const reader = createStockAtmosphereEnergy(config, transform, field(5000))
  const pressurePa = 80_000
  const humidity = 0.008
  const temperatureK = 250
  const { dry, vapor } = atmosphere(temperatureK, humidity, pressurePa)
  const mass = pressurePa / config.gravityMPerS2
  const energy = reader.readState(dry, vapor)
  expect(energy.sensibleEnthalpyJPerM2).toBeCloseTo(mass * stockMoistHeatCapacityJPerKgK(config.specificHeatJPerKgK, humidity) * temperatureK, 5)
  expect(energy.vaporLatentEnergyJPerM2).toBeCloseTo(mass * stockVaporizationHeatJPerKg * humidity, 6)
  expect(energy.surfacePotentialEnergyJPerM2).toBeCloseTo(mass * 5000, 6)
  expect(energy.kineticEnergyJPerM2).toBe(0)
})

it('reads the zonal eastward wind from relative vorticity and removes longitudinal waves', () => {
  const { dry } = atmosphere(250)
  const { latitudesRad, longitudesRad } = transform.grid
  const angularSpeed = 20 / config.radiusM
  /** Sample a reference function across the model latitude and longitude grid. */
  const latLonField = (value: (latitude: number, longitude: number) => number) =>
    Float64Array.from(latitudesRad.flatMap(latitude => longitudesRad.map(longitude => value(latitude, longitude))))
  const vorticity = transform.analyze(latLonField((latitude, longitude) => 2 * angularSpeed * Math.sin(latitude)
    + angularSpeed * Math.cos(latitude) * Math.cos(longitude)))
  const divergence = transform.analyze(latLonField(latitude => angularSpeed * Math.sin(latitude)))
  const temperatureAnomalyK = transform.analyze(latLonField((latitude, longitude) => 250 - config.referenceTemperatureK
    + 8 * Math.sin(latitude) + 5 * Math.cos(latitude) * Math.cos(longitude)))
  const reader = createStockAtmosphereEnergy(config, transform)
  const circulation = reader.readZonalCirculation({ ...dry, layers: layers({ vorticity, divergence, temperatureAnomalyK }) })
  expect(circulation).toHaveLength(SIGMA_LAYER_COUNT)
  for (const { temperatureK, eastWindMPerS } of circulation) {
    for (const [index, latitude] of latitudesRad.entries()) {
      expect(temperatureK[index]).toBeCloseTo(250 + 8 * Math.sin(latitude), 9)
      expect(eastWindMPerS[index]).toBeCloseTo(20 * Math.cos(latitude), 9)
    }
  }
})

it('keeps the external imbalance separate from the two-time-level decomposition', () => {
  const reader = createStockAtmosphereEnergy(config, transform)
  const budget = createStockAtmosphereEnergyBudget(reader, 900)
  const before = history(atmosphere(250), atmosphere(249))
  const advanced = atmosphere(251)
  const after = history(advanced, atmosphere(249.5))
  const pressure = config.referencePressurePa
  const prediction = { clock: { spectralSpanS: 1700, physicalSpanS: 1800, filterHistory: true },
    adiabaticGrid: { surfacePressurePa: field(pressure), layers: layers({ sigma: 0.5, temperatureK: field(249.2),
      windMPerS: { east: field(0), north: field(0) } }) }, specificHumidityKgPerKg: layers(field(0)) }
  const netHeat = 20
  const snowfall = 0.001
  const sublimation = 0.0002
  const repairedVapor = 0.01
  const boundary = { radiativeAndSurfaceFluxWPerM2: netHeat, snowfallKgPerM2PerS: snowfall,
    evaporationKgPerM2PerS: sublimation, surfaceLatentHeatWPerM2: sublimation * stockSublimationHeatJPerKg,
    fixerSourceKgPerM2: repairedVapor }
  budget.add(before, after, prediction, boundary)
  const report = budget.finish()
  const windowBudget = createStockAtmosphereEnergyBudget(reader, 900, 'window')
  windowBudget.add(before, after, prediction, boundary)
  const windowReport = windowBudget.finish()
  expect(windowReport.initialPairMeanJPerM2).toBe(report.initialPairMeanJPerM2)
  expect(windowReport.finalPairMeanJPerM2).toBe(report.finalPairMeanJPerM2)
  expect(windowReport.externalInputJPerM2).toBe(report.externalInputJPerM2)
  expect(windowReport).not.toHaveProperty('decompositionErrorJPerM2')
  expect(windowReport.changeMinusExternalAndRepairJPerM2).toBeCloseTo(report.residualJPerM2! + report.timeFilterJPerM2!, 5)
  const columnCapacity = pressure / config.gravityMPerS2 * config.specificHeatJPerKgK
  const snowfallHeat = (stockSublimationHeatJPerKg - stockVaporizationHeatJPerKg) * snowfall
  const sublimationAdjustment = (stockVaporizationHeatJPerKg - stockSublimationHeatJPerKg) * sublimation
  expect(report.snowfallPhaseExportJPerM2).toBeCloseTo(900 * snowfallHeat, 8)
  expect(report.surfaceSublimationPhaseAdjustmentJPerM2).toBeCloseTo(900 * sublimationAdjustment, 8)
  expect(report.spectralClockAdjustmentJPerM2).toBeCloseTo(-50 * (netHeat + snowfallHeat + sublimationAdjustment), 8)
  expect(report.timeFilterJPerM2).toBeCloseTo(-0.25 * columnCapacity, 5)
  expect(report.adiabaticAndHumidityRepairJPerM2).toBeCloseTo(0.1 * columnCapacity, 5)
  expect(report.diabaticAndDissipationJPerM2).toBeCloseTo(0.9 * columnCapacity, 5)
  expect(report.decompositionErrorJPerM2).toBeCloseTo(0, 5)
  expect(report.residualJPerM2).toBeCloseTo(columnCapacity - 850 * (netHeat + snowfallHeat + sublimationAdjustment)
    - repairedVapor * stockVaporizationHeatJPerKg / 2, 5)
})
