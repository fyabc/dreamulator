import { describe, expect, it } from 'vitest'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { createRadiationProbeModel } from './radiativeAquaplanetProbe'
import { SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { createT21SpectralTransform, t21ModeIndex, T21_MODE_COUNT } from './spectralTransform'
import { createT21StockAtmosphereStep } from './stockAtmosphereStep'
import { createT21SpectralVaporStep } from './spectralVaporStep'
import type { StockSurfaceSnapshot } from './stockSurfaceExchange'
import { createStockCoupledStep } from './stockCoupledStep'
import { decodeStockCoupledCheckpoint, encodeStockCoupledCheckpoint } from './stockCoupledCheckpoint'
import { stockCoupledStepClock } from './stockCoupledClock'
import { solveStockRadiationColumn } from './stockRadiation'
import { createStockSurfaceStep } from './stockSurfaceStep'
import { stockSurfaceSaturation } from './stockSurfaceExchange'

const config = { ...HELD_SUAREZ_CONFIG, referenceTemperatureK: 250 }
const transform = createT21SpectralTransform(config.radiusM)
/** Make a uniform input field for the stock atmosphere test. */
const field = (value = 0) => new Float64Array(transform.grid.points).fill(value)
/** Allocate zeroed T21 coefficients for the reference state. */
const spectrum = () => ({ real: new Float64Array(T21_MODE_COUNT), imaginary: new Float64Array(T21_MODE_COUNT) })
/** Construct fixture inputs in sigma-layer order. */
const layers = <Value>(factory: (index: number) => Value) => Array.from({ length: SIGMA_LAYER_COUNT }, (_, index) => factory(index))
const clock = { spectralSpanS: 1_750, physicalSpanS: 1_800, filterHistory: true }

describe('stock atmosphere coupling', () => {
  it('carries ocean and land reservoirs plus their last pressure-dependent exchange to the next step', async () => {
    const radiative = createRadiationProbeModel('cumulus-convection', false, false, false, 'warm-screen', { stockRadiationOrder: true })
    const parameters = { ...radiative.dryConfig, referenceTemperatureK: 250 }
    const model = createT21StockAtmosphereStep(parameters)
    const { grid } = transform
    const landMask = new Uint8Array(grid.points)
    landMask[0] = 1
    landMask[2] = 1
    const glacierFraction = field()
    glacierFraction[2] = 1
    const nominalStepS = 900
    const runClock = { startStep: 69_696, nominalStepS, spectralStepS: 875, landStepS: nominalStepS, iceStepS: 450, oceanStepS: 600 }
    const landOptics = { bare: [0.2, 0.2], coldSnow: [0.6, 0.6], meltingSnow: [0.35, 0.35], meltingGlacier: [0.45, 0.39] } as const
    const oceanOptics = { openWater: [0.1, 0.1], iceAt273K: [0.5, 0.5], maximumIce: [0.7, 0.7] } as const
    const surface = createStockSurfaceStep(grid, parameters, { landMask, glacierFraction, forestFraction: field(),
      routingGeopotentialM2PerS2: field(),
      mixedLayerDepthM: field(50), soilWaterCapacityKgPerM2: field(500), landRoughnessM: field(2), landOptics, oceanOptics,
      landStepS: runClock.landStepS, iceStepS: runClock.iceStepS, oceanStepS: runClock.oceanStepS })
    const dry = { logSurfacePressureRatio: spectrum(), layers: layers(() => ({
      vorticity: spectrum(), divergence: spectrum(), temperatureAnomalyK: spectrum(),
    })) }
    const cloud = { layerFraction: layers(() => field()), liquidMassFraction: layers(() => field()) }
    const before = { atmosphere: { dry: { current: dry, previousFiltered: dry },
      vapor: model.seedVapor(field(parameters.referencePressurePa), layers(() => field(0.003))) },
    surface: surface.initialize(295, 300), elapsedS: 0, radiationCloudHistory: cloud }
    expect(before.surface.land[0]?.snowWaterKgPerM2).toBe(0)
    expect(before.surface.land[2]?.snowWaterKgPerM2).toBe(5000)
    expect(before.surface.exchange[2].albedo).toEqual(landOptics.meltingGlacier)
    expect(before.surface.exchange[2].wetness).toBe(1)
    expect(stockCoupledStepClock(runClock, 0)).toEqual({ completedSteps: 0, nextStep: 69_696, ...clock })
    expect(() => createStockCoupledStep(model, surface, radiative, { ...runClock, landStepS: 450 })).toThrow('surface clocks')
    const coupled = createStockCoupledStep(model, surface, radiative, runClock)
    const result = await coupled.advance(before)
    expect(result.state.elapsedS).toBe(nominalStepS)
    expect(result.state.surface.land[0]?.skinTemperatureK).not.toBe(295)
    expect(result.state.surface.ocean.skinTemperatureK[1]).toBe(300)
    expect(result.state.surface.ocean.mixedLayerTemperatureK[1]).not.toBe(300)
    expect(result.state.surface.exchange[0].skinTemperatureK).toBe(result.state.surface.land[0]?.skinTemperatureK)
    expect(result.state.surface.exchange[1].saturationSpecificHumidityKgPerKg)
      .toBe(stockSurfaceSaturation(300, parameters.referencePressurePa, parameters.gasConstantJPerKgK))
    expect(result.state.surface.exchange[0].availableWaterKgPerM2).toBe(result.state.surface.land[0]?.soilWaterKgPerM2)
    expect(result.state.surface.exchange[2].wetness).toBe(1)
    expect(result.state.surface.exchange[2].albedo[0]).toBeGreaterThanOrEqual(landOptics.meltingGlacier[0])
    expect(result.state.radiationCloudHistory).toBe(result.columns.radiationCloudHistory)
    expect(Math.abs(result.air.water.residualKgPerM2)).toBeLessThan(1e-12)

    result.state.surface.ocean.pendingHeatToIceWPerM2[1] = -100
    result.state.surface.riverWaterKgPerM2[0] = 20
    const inputs = { comparisonSha256: 'a'.repeat(64), surfaceSha256: 'b'.repeat(64), warmStartSha256: 'c'.repeat(64), clock: runClock }
    const saved = encodeStockCoupledCheckpoint(result.state, inputs)
    const restored = decodeStockCoupledCheckpoint(saved, inputs, landMask)
    expect(restored).toEqual(result.state)
    const warmSurface = { ...before.surface, exchange: before.surface.exchange.map((snapshot, point) =>
      point === 0 ? { ...snapshot, wetness: 2.5 } : snapshot) }
    const warmEntry = encodeStockCoupledCheckpoint({ ...before, surface: warmSurface }, inputs)
    expect(decodeStockCoupledCheckpoint(warmEntry, inputs, landMask).surface.exchange[0].wetness).toBe(2.5)
    expect(stockCoupledStepClock(runClock, restored.elapsedS)).toEqual({ completedSteps: 1, nextStep: 69_697, ...clock })
    const continued = await coupled.advance(result.state)
    const resumed = await coupled.advance(restored)
    expect(encodeStockCoupledCheckpoint(resumed.state, inputs)).toBe(encodeStockCoupledCheckpoint(continued.state, inputs))
    expect(resumed.air.water).toEqual(continued.air.water)
    expect(resumed.columns.surface.netSurfaceHeatWPerM2).toEqual(continued.columns.surface.netSurfaceHeatWPerM2)
    expect(() => decodeStockCoupledCheckpoint(saved, { ...inputs, surfaceSha256: 'd'.repeat(64) }, landMask)).toThrow('run inputs')
    expect(() => decodeStockCoupledCheckpoint(saved, { ...inputs, clock: { ...runClock, iceStepS: 900 } }, landMask)).toThrow('run inputs')
    expect(() => decodeStockCoupledCheckpoint(saved, { ...inputs, warmStartSha256: undefined }, landMask)).toThrow('run inputs')
    expect(() => decodeStockCoupledCheckpoint(saved.replace('"nextStep":69697', '"nextStep":69696'), inputs, landMask)).toThrow('calendar step')
    expect(() => decodeStockCoupledCheckpoint(saved, inputs, new Uint8Array(grid.points))).toThrow('land or exchange state')
    expect(() => decodeStockCoupledCheckpoint('{"state":{}}', inputs, landMask)).toThrow('version')

    const cold = await coupled.advanceColdStart(before)
    expect(cold.startup.map(phase => phase.state.elapsedS)).toEqual([0, 0, 0])
    for (const phase of cold.startup) {
      expect(phase.ground.ocean).toBeUndefined()
      expect(phase.state.surface.ocean).toBe(before.surface.ocean)
      expect(phase.state.atmosphere.dry.previousFiltered).toBe(before.atmosphere.dry.previousFiltered)
      expect(phase.state.atmosphere.vapor.previousFiltered).toBe(before.atmosphere.vapor.previousFiltered)
    }
    expect(cold.first.state.elapsedS).toBe(nominalStepS)
    expect(cold.first.state.surface.land[0]?.skinTemperatureK).not.toBe(cold.startup[2].state.surface.land[0]?.skinTemperatureK)
    expect(cold.first.state.surface.ocean.mixedLayerTemperatureK[1]).not.toBe(before.surface.ocean.mixedLayerTemperatureK[1])
  }, 30_000)

  it('writes boundary, radiation, convection and rain tendencies using the shared spectral clock', async () => {
    const radiative = createRadiationProbeModel('cumulus-convection', false, false, false, 'warm-screen', { stockRadiationOrder: true })
    const parameters = { ...radiative.dryConfig, referenceTemperatureK: 250 }
    const model = createT21StockAtmosphereStep(parameters)
    const dry = { logSurfacePressureRatio: spectrum(), layers: layers(() => ({
      vorticity: spectrum(), divergence: spectrum(), temperatureAnomalyK: spectrum(),
    })) }
    const vapor = model.seedVapor(field(parameters.referencePressurePa), layers(() => field(0.003)))
    const before = { dry: { current: dry, previousFiltered: dry }, vapor }
    const prediction = await model.predict(before, clock)
    const climate = radiative.initialState()
    const surfaces = Array.from({ length: transform.grid.points }, (): StockSurfaceSnapshot => ({ land: false,
      skinTemperatureK: 300, albedo: [0.1, 0.1], saturationSpecificHumidityKgPerKg: 0.020, roughnessM: 0.000015, wetness: 1 }))
    const wet = radiative.advanceStockColumnPhysics(climate, 900, prediction, surfaces)
    const batched = await radiative.advanceStockColumnPhysicsWithRadiation(async columns => {
      expect(columns).toHaveLength(transform.grid.points)
      return columns.map(solveStockRadiationColumn)
    }, climate, 900, prediction, surfaces, 900)
    expect(batched).toEqual(wet)
    const result = await model.finishColumn(prediction, wet.column)
    const expectedWaterRate = transform.areaMean(wet.surface.evaporationKgPerM2PerS)
    expect(expectedWaterRate).toBeGreaterThan(0)
    const convectionRate = transform.areaMean(wet.precipitation.convectiveKgPerM2PerS)
    expect(convectionRate).toBeGreaterThan(0)
    const rainfallRate = convectionRate + transform.areaMean(wet.precipitation.stratiformKgPerM2PerS)
    expect(wet.radiationCloudHistory.liquidMassFraction.some(layer => layer.some(value => value > 0))).toBe(true)
    expect(result.water.spectralSourceKgPerM2).toBeCloseTo((expectedWaterRate - rainfallRate) * clock.spectralSpanS, 12)
    expect(result.water.physicalColumnSourceKgPerM2).toBeCloseTo((expectedWaterRate - rainfallRate) * clock.physicalSpanS, 12)
    expect(Math.abs(result.water.residualKgPerM2)).toBeLessThan(1e-12)
    expect(result.history.dry.current.layers[0].temperatureAnomalyK.real[0]).not.toBe(0)
  })

  it('builds the wet input from both predictors and writes separate heat and water rates using the spectral clock', async () => {
    const model = createT21StockAtmosphereStep(config)
    /** Build a dry resting time level with pressure and all atmospheric modes allocated. */
    const dry = () => ({ logSurfacePressureRatio: spectrum(), layers: layers(() => ({
      vorticity: spectrum(), divergence: spectrum(), temperatureAnomalyK: spectrum(),
    })) })
    const current = dry()
    const previousFiltered = dry()
    const meanScale = Math.sqrt(4 * Math.PI)
    current.layers[0].temperatureAnomalyK.real[0] = 1 * meanScale
    previousFiltered.layers[0].temperatureAnomalyK.real[0] = 2 * meanScale
    const pressure = field(config.referencePressurePa)
    const vapor = { current: model.seedVapor(pressure, layers(() => field(0.002))).current,
      previousFiltered: model.seedVapor(pressure, layers(() => field(0.003))).previousFiltered }
    const prediction = await model.predict({ dry: { current, previousFiltered }, vapor }, clock)
    expect(prediction.adiabaticGrid.layers[0].temperatureK[0]).toBeCloseTo(252, 12)
    expect(prediction.specificHumidityKgPerKg[0][0]).toBeCloseTo(0.003, 14)
    expect(Math.max(...prediction.convectiveTransportSupplyKgPerM2.flatMap(layer => Array.from(layer, Math.abs)))).toBeLessThan(1e-10)

    const heatRateKPerS = 2e-4
    const humidityRateKgPerKgPerS = 2e-7
    const stock = await model.finish(prediction, layers(index => ({ windMPerS2: { east: field(), north: field() },
      temperatureKPerS: field(index === 0 ? heatRateKPerS : 0) })), layers(index => field(index === 0 ? humidityRateKgPerKgPerS : 0)))
    expect(stock.history.dry.current.layers[0].temperatureAnomalyK.real[0] / meanScale).toBeCloseTo(2 + heatRateKPerS * clock.spectralSpanS, 12)
    expect(stock.history.vapor.current[0].real[0] / meanScale).toBeCloseTo(0.003 + humidityRateKgPerKgPerS * clock.spectralSpanS, 14)
    const mass = config.referencePressurePa * SIGMA_LAYER_WIDTH / config.gravityMPerS2
    const moistureAdded = mass * humidityRateKgPerKgPerS * clock.spectralSpanS
    expect(stock.water.spectralSourceKgPerM2).toBeCloseTo(moistureAdded, 12)
    expect(stock.water.startingPairMeanKgPerM2).toBeCloseTo(mass * SIGMA_LAYER_COUNT * 0.0025, 12)
    const filterSource = 0.1 * (mass * SIGMA_LAYER_COUNT * 0.002 + moistureAdded) / 2
    expect(stock.water.filterPairSourceKgPerM2).toBeCloseTo(filterSource, 12)
    expect(stock.water.endingPairMeanKgPerM2 - stock.water.startingPairMeanKgPerM2).toBeCloseTo(moistureAdded / 2 + filterSource, 12)
    expect(Math.abs(stock.water.residualKgPerM2)).toBeLessThan(1e-12)
  })

  it('scales signed convective supply with the physical span without changing the vapor predictor or filtering at startup', async () => {
    const vapor = createT21SpectralVaporStep(config.radiusM, config.gravityMPerS2, config.referencePressurePa, config.rotationRadPerS)
    const mode = t21ModeIndex(2, 1)
    const modes = spectrum()
    modes.real[mode] = 3e-6
    const pressure = field(config.referencePressurePa)
    const current = layers(() => transform.analyze(field(0.002)))
    const previousFiltered = layers(() => transform.analyze(field(0.003)))
    const history = { current, previousFiltered }
    const forcing = {
      windsMPerS: layers(() => transform.windFromVorticityDivergence(spectrum(), modes)),
      downwardSigmaVelocityPerS: layers(() => field()).slice(1),
      predictedSurfacePressurePa: pressure, predictorSpanS: clock.spectralSpanS, timeFilter: 0.1,
    }
    const standard = await vapor.predict(history, { ...forcing, stock: { ...clock } })
    const startup = await vapor.predict(history, { ...forcing, stock: { physicalSpanS: clock.physicalSpanS / 2, filterHistory: false } })
    expect(startup.specificHumidityKgPerKg).toEqual(standard.specificHumidityKgPerKg)
    expect(startup.transportSupplyKgPerM2![0]).toEqual(standard.transportSupplyKgPerM2![0].map(value => value / 2))
    expect(Math.min(...startup.transportSupplyKgPerM2![0])).toBeLessThan(0)
    expect(Math.max(...startup.transportSupplyKgPerM2![0])).toBeGreaterThan(0)
    expect((await vapor.finish(startup, layers(() => field()))).previousFiltered).toBe(previousFiltered)
  })
})
