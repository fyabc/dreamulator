import { describe, expect, it, vi } from 'vitest'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { t21ModeIndex, T21_MODE_COUNT, type RealSpectrum } from './spectralTransform'
import { createT21StockDryStep, type StockDryState } from './stockDryStep'

const rotationPeriodS = 92_000
const config = { ...HELD_SUAREZ_CONFIG, referenceTemperatureK: 250, rotationRadPerS: 2 * Math.PI / rotationPeriodS }
const model = createT21StockDryStep(config)
const { transform } = model
const spectralSpanS = 1_840
const physicalSpanS = 1_800
const scaledSpan = spectralSpanS / rotationPeriodS
const uniform = t21ModeIndex(0, 0)
const zonal = t21ModeIndex(2, 0)
const peak = t21ModeIndex(21, 8)
const half = t21ModeIndex(18, 2)
const cutoff = t21ModeIndex(15, 3)

/** Allocate zeroed real and imaginary spectral coefficients for a dry fixture. */
const spectrum = () => ({ real: new Float64Array(T21_MODE_COUNT), imaginary: new Float64Array(T21_MODE_COUNT) })
/** Build a dry stock time level at rest with all spectra allocated. */
const state = (): StockDryState => ({ logSurfacePressureRatio: spectrum(), layers: Array.from({ length: SIGMA_LAYER_COUNT },
  () => ({ vorticity: spectrum(), divergence: spectrum(), temperatureAnomalyK: spectrum() })) })

describe('T21 stock dry leapfrog writeback', () => {
  it('projects adiabatic pressure and thermal tendencies in double precision and passes the full mass flux to vapor transport', () => {
    const accelerate = vi.fn(async () => { throw new Error('Adiabatic dynamics must use the double-precision transform') })
    const probe = createT21StockDryStep(config, undefined, {
      analyze: accelerate,
      synthesize: accelerate,
      gradient: accelerate,
      analyzeVector: accelerate,
      windFromVorticityDivergence: accelerate,
      projectStockTendencies: accelerate,
    })
    const pressureOnly = state()
    pressureOnly.logSurfacePressureRatio.real[zonal] = 0.1
    const pressureTendency = probe.prepareDynamics(pressureOnly).tendency
    expect(pressureTendency.layers.every(({ divergence, vorticity }) =>
      [divergence, vorticity].every(field => field.real.every(rate => rate === 0) && field.imaginary.every(rate => rate === 0)))).toBe(true)
    const divergent = state()
    divergent.layers[0].divergence.real[zonal] = 1e-6
    const humidity = 0.025
    const moisture = new Float64Array(transform.grid.points * SIGMA_LAYER_COUNT).fill(humidity)
    const { downwardSigmaVelocityPerS, windsMPerS, tendency } = probe.prepareDynamics(divergent, moisture)
    const topDivergence = transform.synthesize(divergent.layers[0].divergence)
    const gasContrast = 461.51 / config.gasConstantJPerKgK - 1
    const heatCapacityRatio = 1 + humidity * (1870 / config.specificHeatJPerKgK - 1)
    const compressionScale = config.referenceTemperatureK * ((1 + gasContrast * humidity) / heatCapacityRatio - 1)
      * config.gasConstantJPerKgK / config.specificHeatJPerKgK
    expect(tendency.logSurfacePressureRatio.real.every(rate => rate === 0)).toBe(true)
    const expectedHeating = transform.analyze(topDivergence.map(value => -compressionScale * value))
    expect(tendency.layers[0].temperatureAnomalyK.real[zonal]).toBeCloseTo(expectedHeating.real[zonal], 17)
    expect(tendency.layers[1].temperatureAnomalyK.real[zonal]).toBeCloseTo(Math.log(2) * expectedHeating.real[zonal], 17)
    expect(downwardSigmaVelocityPerS[0][0]).toBeCloseTo(-SIGMA_LAYER_WIDTH * (1 - SIGMA_LAYER_WIDTH) * topDivergence[0], 19)
    expect(windsMPerS[0]).toEqual(transform.windFromVorticityDivergence(divergent.layers[0].vorticity, divergent.layers[0].divergence))
    expect(accelerate).not.toHaveBeenCalled()
  })

  it('reads wet-physics input from the adiabatic predictor and projects its separate grid tendencies', async () => {
    const current = state()
    const previousFiltered = state()
    const uniformNormalization = Math.sqrt(4 * Math.PI)
    current.layers[0].temperatureAnomalyK.real[uniform] = 2 * uniformNormalization
    previousFiltered.layers[0].temperatureAnomalyK.real[uniform] = 3 * uniformNormalization
    const dynamics = model.prepareDynamics(current)
    expect(dynamics.windsMPerS).toHaveLength(SIGMA_LAYER_COUNT)
    expect(dynamics.downwardSigmaVelocityPerS).toHaveLength(SIGMA_LAYER_COUNT - 1)
    expect(dynamics.downwardSigmaVelocityPerS.every(layer => layer.every(value => value === 0))).toBe(true)
    const prediction = model.predict({ current, previousFiltered }, dynamics.tendency, spectralSpanS)
    const grid = await model.readPhysicsGrid(prediction)
    expect(grid.layers[0].temperatureK[0]).toBeCloseTo(253, 12)
    expect(grid.surfacePressurePa[0]).toBe(config.referencePressurePa)
    /** Build a constant column tendency grid for the writeback check. */
    const field = (value = 0) => new Float64Array(transform.grid.points).fill(value)
    const rate = 1e-4
    const diabaticRates = await model.projectDiabaticRates(grid.layers.map((_, level) => ({
      windMPerS2: { east: field(), north: field() }, temperatureKPerS: field(level === 0 ? rate : 0),
    })))
    const result = await model.finish(prediction, { surfacePressurePa: grid.surfacePressurePa, physicalSpanS, diabaticRates })
    expect(result.current.layers[0].temperatureAnomalyK.real[uniform] / uniformNormalization).toBeCloseTo(3 + spectralSpanS * rate, 12)
    expect(grid.layers[0].temperatureK[0]).toBeCloseTo(253, 12)
  })

  it('keeps wet-physics temperature and pressure in double precision with an accelerated transform', async () => {
    const synthesize = vi.fn(async (field: RealSpectrum) => transform.synthesize(field).map(Math.fround))
    const winds = vi.fn(async (vorticity: RealSpectrum, divergence: RealSpectrum) =>
      transform.windFromVorticityDivergence(vorticity, divergence))
    const accelerated = createT21StockDryStep(config, undefined, {
      /** Forward scalar projection to the CPU reference operator. */
      analyze: async (...args) => transform.analyze(...args),
      synthesize,
      /** Forward gradient reconstruction to the CPU reference operator. */
      gradient: async (...args) => transform.gradient(...args),
      /** Forward vector projection to the CPU reference operator. */
      analyzeVector: async (...args) => transform.analyzeVector(...args),
      windFromVorticityDivergence: winds,
    })
    const next = state()
    next.logSurfacePressureRatio.real[zonal] = 0.025
    const layer = next.layers[7]
    layer.temperatureAnomalyK.real[uniform] = -37.125_000_125 * Math.sqrt(4 * Math.PI)
    layer.temperatureAnomalyK.imaginary[peak] = 0.5
    layer.vorticity.real[zonal] = 1e-6
    const prediction = { next, history: { current: next, previousFiltered: next }, spanS: spectralSpanS }
    const grid = await accelerated.readPhysicsGrid(prediction)

    expect(grid.layers[7].temperatureK).toEqual(transform.synthesize(layer.temperatureAnomalyK)
      .map(anomaly => config.referenceTemperatureK + anomaly))
    expect(synthesize).not.toHaveBeenCalled()
    expect(grid.surfacePressurePa).toEqual(transform.synthesize(next.logSurfacePressureRatio)
      .map(logRatio => config.referencePressurePa * Math.exp(logRatio)))
    expect(winds).toHaveBeenCalledTimes(SIGMA_LAYER_COUNT)
    expect(grid.layers[7].windMPerS).toEqual(transform.windFromVorticityDivergence(layer.vorticity, layer.divergence))
  })

  it('keeps the column tendency projection in double precision with an accelerated transform', async () => {
    const batch = vi.fn(async () => { throw new Error('Column tendencies must use the double-precision transform') })
    const accelerated = createT21StockDryStep(config, undefined, {
      analyze: batch, synthesize: batch, gradient: batch, analyzeVector: batch, windFromVorticityDivergence: batch, batch,
    })
    /** Sample a nonuniform latitude and longitude pattern for the column projection check. */
    const gridField = (scale: number) => Float64Array.from(Array.from(transform.grid.latitudeSines).flatMap(
      sine => Array.from(transform.grid.longitudesRad, longitude => scale * sine * Math.cos(longitude))))
    const rates = Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) => ({
      windMPerS2: { east: gridField(1e-6 * (layer + 1)), north: gridField(2e-6) },
      temperatureKPerS: gridField(1e-4 * (layer + 1)),
    }))
    expect(await accelerated.projectDiabaticRates(rates)).toEqual(await model.projectDiabaticRates(rates))
    expect(batch).not.toHaveBeenCalled()
  })

  it('adds physical tendencies first, with both momentum increments taken from the same predictor', async () => {
    const next = state()
    const old = state()
    const filtered = state()
    const rates = state()
    next.logSurfacePressureRatio.real[zonal] = 0.1
    old.logSurfacePressureRatio.real[zonal] = 0.2
    filtered.logSurfacePressureRatio.real[zonal] = -0.15
    next.layers[0].vorticity.real[peak] = 2e-5
    rates.layers[0].vorticity.real[peak] = 4e-9
    next.layers[0].divergence.imaginary[half] = 7e-6
    next.layers[0].divergence.real[cutoff] = 1e-6
    next.layers[2].temperatureAnomalyK.real[peak] = 1
    rates.layers[2].temperatureAnomalyK.real[peak] = 2e-4
    rates.layers[2].temperatureAnomalyK.real[uniform] = 2e-4
    const prediction = { next, history: { current: old, previousFiltered: filtered }, spanS: spectralSpanS }
    const physics = { surfacePressurePa: model.surfacePressurePa(next), physicalSpanS, diabaticRates: rates.layers }
    const result = await model.finish(prediction, physics)
    const layer = result.current.layers[0]
    /** Compute the implicit damping multiplier for the reference spectral update. */
    const remaining = (days: number, factor = 1) => 1 / (1 + scaledSpan * factor / days)
    expect(layer.vorticity.real[peak]).toBeCloseTo((2e-5 + 4e-9 * spectralSpanS) * (remaining(20) + remaining(1.1) - 1), 15)
    expect(layer.divergence.imaginary[half]).toBeCloseTo(7e-6 * (remaining(20) + remaining(0.2, 0.25) - 1), 15)
    expect(layer.divergence.real[cutoff]).toBeCloseTo(1e-6 * remaining(20), 15)
    expect(result.current.layers[2].temperatureAnomalyK.real[peak]).toBeCloseTo((1 + 2e-4 * spectralSpanS) * remaining(5.6), 13)
    expect(result.current.layers[2].temperatureAnomalyK.real[uniform]).toBeCloseTo(2e-4 * spectralSpanS, 13)
    expect(result.previousFiltered.layers[0].vorticity.real[peak]).toBeCloseTo(0.1 * layer.vorticity.real[peak], 15)
    expect(result.previousFiltered.logSurfacePressureRatio.real[zonal]).toBe((0.8 * 0.2 + 0.1 * -0.15) + 0.1 * 0.1)
    const startup = await model.finish(prediction, { ...physics, filter: false })
    expect(startup.previousFiltered).toBe(filtered)
    expect(startup.current).toEqual(result.current)
  })

  it('converts drag loss locally and redistributes horizontal diffusion loss by pressure and moist heat capacity', async () => {
    const next = state()
    next.logSurfacePressureRatio.real[zonal] = 0.2
    const layer = next.layers[0]
    layer.vorticity.real[peak] = 1e-5
    const pressure = model.surfacePressurePa(next)
    const humidity = new Float64Array(transform.grid.points * SIGMA_LAYER_COUNT).fill(0.025)
    const { east, north } = transform.windFromVorticityDivergence(layer.vorticity, layer.divergence)
    const speedSquared = north.map((value, point) => value ** 2 + east[point] ** 2)
    /** Compute the expected per-second kinetic energy change from the implicit damping law. */
    const lossFraction = (days: number) => (1 - (1 + scaledSpan / days) ** -2) / (2 * physicalSpanS)
    const heatCapacity = 0.975 * config.specificHeatJPerKgK + 0.025 * 1870
    const dragRate = transform.analyze(speedSquared.map(value => value * lossFraction(20) / heatCapacity))
    const globalLoss = transform.areaMean(speedSquared.map((value, point) => value * pressure[point])) * lossFraction(1.1)
    const diffusionRate = transform.analyze(pressure.map(value => globalLoss / (value * heatCapacity)))
    const { current, dissipationHeating } = await model.finish({ next, history: { current: next, previousFiltered: next }, spanS: spectralSpanS },
      { surfacePressurePa: pressure, specificHumidityKgPerKg: humidity, physicalSpanS })
    for (const component of ['real', 'imaginary'] as const) {
      expect(Math.max(...dragRate[component].map((value, mode) => Math.abs(value - dissipationHeating[0].dragKPerS[component][mode])))).toBeLessThan(1e-17)
      expect(Math.max(...diffusionRate[component].map((value, mode) => Math.abs(value - dissipationHeating[0].diffusionKPerS[component][mode])))).toBeLessThan(1e-17)
      expect(Math.max(...current.layers[0].temperatureAnomalyK[component].map((value, mode) =>
        Math.abs(value - spectralSpanS * (dragRate[component][mode] + diffusionRate[component][mode]))))).toBeLessThan(1e-13)
    }
    expect(dissipationHeating[0].dragKPerS.real[uniform]).toBeGreaterThan(0)
    expect(dissipationHeating[0].diffusionKPerS.real[uniform]).toBeGreaterThan(0)
  })
})
