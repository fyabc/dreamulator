import { describe, expect, it } from 'vitest'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { exchangeStockSurface, mixStockBoundaryColumn } from './stockBoundaryLayer'
import { stockMoistHeatCapacityJPerKgK } from './stockThermodynamics'

const base = { temperatureK: 284, specificHumidityKgPerKg: 0.006, eastMPerS: 5, northMPerS: -2 }
const soil = { skinTemperatureK: 298, saturationSpecificHumidityKgPerKg: 0.024, pressurePa: 100_000,
  roughnessM: 2, wetness: 1, land: true, availableWaterKgPerM2: 0.001 }

describe('stock grid-column boundary layer', () => {
  it('reports code 167 before adding friction heat to the atmospheric layer', () => {
    const config = HELD_SUAREZ_CONFIG
    const result = exchangeStockSurface(base, soil, config, 1_800, 900)
    const extrapolation = SIGMA_CENTERS[SIGMA_LAYER_COUNT - 1] ** (-config.gasConstantJPerKgK / config.specificHeatJPerKgK)
    const scale = result.scalarSpeedMPerS * 1_800 * config.gravityMPerS2
      / (config.gasConstantJPerKgK * soil.skinTemperatureK * SIGMA_LAYER_WIDTH)
    const reference = extrapolation * (base.temperatureK + scale * soil.skinTemperatureK) / (1 + scale * extrapolation)

    expect(result.airTemperature2MK).toBeCloseTo(reference, 12)
    expect(result.airTemperature2MK).toBeLessThan(result.air.temperatureK * extrapolation)
  })

  it('retains friction heating when the damped wind rounds back to its initial value', () => {
    const spanS = 1e-13
    const config = HELD_SUAREZ_CONFIG
    const result = exchangeStockSurface(base, soil, config, spanS, spanS)
    const exposure = result.momentumSpeedMPerS * spanS * config.gravityMPerS2
      / (config.gasConstantJPerKgK * soil.skinTemperatureK * SIGMA_LAYER_WIDTH)
    const heatCapacity = stockMoistHeatCapacityJPerKgK(config.specificHeatJPerKgK, base.specificHumidityKgPerKg)
    const weakDragWarming = (base.eastMPerS ** 2 + base.northMPerS ** 2) * exposure / heatCapacity

    expect(1 + exposure).toBe(1)
    expect(result.air.eastMPerS).toBe(base.eastMPerS)
    expect(result.air.northMPerS).toBe(base.northMPerS)
    expect(result.frictionWarmingK / weakDragWarming).toBeCloseTo(1, 14)
  })

  it('limits land evaporation using the nominal surface step, not the column span', () => {
    const result = exchangeStockSurface(base, soil, HELD_SUAREZ_CONFIG, 1_800, 900)
    expect(result.evaporationKgPerM2PerS * 900).toBeCloseTo(soil.availableWaterKgPerM2, 14)
    expect(result.air.specificHumidityKgPerKg).toBeGreaterThan(base.specificHumidityKgPerKg)
    expect(result.frictionWarmingK).toBeGreaterThan(0)
    expect(result.air.eastMPerS).toBeLessThan(base.eastMPerS)
    const humid = exchangeStockSurface({ ...base, specificHumidityKgPerKg: 0.03 }, soil, HELD_SUAREZ_CONFIG, 1_800, 900)
    expect(humid.evaporationKgPerM2PerS).toBe(0)
  })

  it('conserves column vapor and momentum and puts the lost kinetic energy into heat', () => {
    /** Fill a numeric column using the supplied layer-index function. */
    const layers = (make: (level: number) => number) => Float64Array.from({ length: SIGMA_LAYER_COUNT }, (_, level) => make(level))
    const input = { temperatureK: Float64Array.from(SIGMA_CENTERS, sigma => 300 * sigma ** 0.27),
      specificHumidityKgPerKg: layers(level => 0.0001 + level ** 2 * 1e-4),
      eastMPerS: layers(level => 5 - 3 * level), northMPerS: layers(level => 1 + level) }
    const actual = mixStockBoundaryColumn(input, input.specificHumidityKgPerKg, HELD_SUAREZ_CONFIG, 1_800)
    /** Total the test profile over its sigma layers. */
    const sum = (field: Float64Array) => field.reduce((total, value) => total + value, 0)
    for (const key of ['eastMPerS', 'northMPerS', 'specificHumidityKgPerKg'] as const) {
      expect(sum(actual[key])).toBeCloseTo(sum(input[key]), 12)
    }
    const kineticLoss = sum(input.eastMPerS.map((east, level) => (east ** 2 + input.northMPerS[level] ** 2
      - actual.eastMPerS[level] ** 2 - actual.northMPerS[level] ** 2) / 2))
    const specificHeat = HELD_SUAREZ_CONFIG.specificHeatJPerKgK
    const frictionHeat = sum(actual.frictionWarmingK.map((value, level) => value
      * (specificHeat * (1 - input.specificHumidityKgPerKg[level]) + 1870 * input.specificHumidityKgPerKg[level])))
    expect(kineticLoss).toBeGreaterThan(0)
    expect(frictionHeat).toBeCloseTo(kineticLoss, 12)
  })
})
