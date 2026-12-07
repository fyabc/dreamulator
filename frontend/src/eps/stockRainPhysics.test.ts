import { describe, expect, it } from 'vitest'
import { HELD_SUAREZ_CONFIG as constants } from './heldSuarez'
import { tetensSaturation } from './moistColumn'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { adjustStockDryConvection, adjustStockDryConvectionColumns, condenseStockColumn, fallStockPrecipitation } from './stockRainPhysics'
import { stockMoistHeatCapacityJPerKgK, stockSublimationHeatJPerKg, stockVaporizationHeatJPerKg,
  stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'

/** Create a constant scalar profile over the stock sigma layers. */
const field = (value = 0) => new Float64Array(SIGMA_LAYER_COUNT).fill(value)
/** Sum the diagnostic profile over the column. */
const sum = (values: Float64Array) => values.reduce((total, value) => total + value, 0)
const pressurePa = 100_000
const layerMass = pressurePa * SIGMA_LAYER_WIDTH / constants.gravityMPerS2
const bottom = SIGMA_LAYER_COUNT - 1
const gasRatio = constants.gasConstantJPerKgK / stockWaterVaporGasConstantJPerKgK

describe('stock rain column physics', () => {
  it('preserves the exact temperature of layers outside dry convective mixing', () => {
    const kappa = constants.gasConstantJPerKgK / constants.specificHeatJPerKgK
    const stable = {
      temperatureK: Float64Array.from(SIGMA_CENTERS, (sigma, level) => sigma ** kappa * (350 - 5 * level)),
      specificHumidityKgPerKg: field(0.001),
    }
    // This value changes by an ulp if converted to potential temperature and back.
    stable.temperatureK[1] = 200.61942146668537
    expect(adjustStockDryConvection(stable, kappa).temperatureK).toEqual(stable.temperatureK)

    const unstable = { ...stable, temperatureK: stable.temperatureK.slice() }
    unstable.temperatureK[bottom] = SIGMA_CENTERS[bottom] ** kappa * 314
    const mixed = adjustStockDryConvection(unstable, kappa)
    expect(mixed.temperatureK[bottom]).toBeLessThan(unstable.temperatureK[bottom])
    expect(mixed.temperatureK.slice(0, bottom - 1)).toEqual(unstable.temperatureK.slice(0, bottom - 1))
  })

  it('mixes the lowest unstable pair by sigma mass and keeps the dry temperature integral', () => {
    const kappa = constants.gasConstantJPerKgK / constants.specificHeatJPerKgK
    const factor = SIGMA_CENTERS.map(sigma => sigma ** kappa)
    const input = { temperatureK: Float64Array.from(factor, (scale, level) => scale * (level === bottom ? 290 : 310 - level * 3)),
      specificHumidityKgPerKg: Float64Array.from(factor, (_, level) => 0.001 * level) }
    const result = adjustStockDryConvection(input, kappa)
    expect(result.temperatureK[bottom] / factor[bottom]).toBeCloseTo(result.temperatureK[bottom - 1] / factor[bottom - 1], 12)
    expect(result.specificHumidityKgPerKg[bottom]).toBeCloseTo(0.0085, 15)
    expect(sum(result.temperatureK)).toBeCloseTo(sum(input.temperatureK), 11)
    expect(sum(result.specificHumidityKgPerKg)).toBeCloseTo(sum(input.specificHumidityKgPerKg), 15)
  })

  it('matches the native mixing boundary on either side of a nearly neutral layer', () => {
    const kappa = 0.286
    for (const [aboveK, includesAbove] of [[259.74136697389935, true], [259.7413669738994, false], [259.74136697389946, false]] as const) {
      const input = {
        temperatureK: Float64Array.from(SIGMA_CENTERS, (sigma, level) => sigma ** kappa * (350 - 5 * level)),
        specificHumidityKgPerKg: Float64Array.from(SIGMA_CENTERS, (_, level) => 0.001 * level),
      }
      input.temperatureK.set([aboveK, 268.23789522002085, 278.8787265466621], bottom - 2)
      const result = adjustStockDryConvection(input, kappa)
      expect(result.specificHumidityKgPerKg[bottom - 2]).toBeCloseTo(includesAbove ? 0.008 : 0.007, 15)
      expect(result.specificHumidityKgPerKg[bottom]).toBeCloseTo(includesAbove ? 0.008 : 0.0085, 15)
    }
  })

  it('skips dry adjustment in every column when one column exceeds the native iteration limit', () => {
    const kappa = 0.286
    /** Convert prescribed potential temperatures to a stock column with the supplied humidity. */
    const thermalColumn = (potentialK: number[]) => ({
      temperatureK: Float64Array.from(potentialK, (theta, level) => theta * SIGMA_CENTERS[level] ** kappa),
      specificHumidityKgPerKg: Float64Array.from(potentialK, (_, level) => level * 0.001),
    })
    const unstable = thermalColumn([350, 345, 340, 335, 330, 325, 320, 315, 300, 304])
    const limited = thermalColumn([262, 319, 277, 341, 277, 290, 349, 288, 336, 336])
    const stable = thermalColumn([350, 345, 340, 335, 330, 325, 320, 315, 310, 305])
    const control = adjustStockDryConvectionColumns([unstable, stable], kappa)[0]
    expect(control.temperatureK[bottom] - unstable.temperatureK[bottom]).toBeCloseTo(-1.9395297545609649, 12)
    expect(control.specificHumidityKgPerKg[bottom]).toBeCloseTo(0.0085, 15)
    const input = [unstable, limited, stable]
    expect(adjustStockDryConvectionColumns(input, kappa)).toBe(input)
    expect(unstable.specificHumidityKgPerKg[bottom]).toBeCloseTo(0.009, 15)
  })

  it('uses the untended humidity for condensation heat and preserves the amount of water removed', () => {
    const base = { temperatureK: field(270), specificHumidityKgPerKg: field(0.001) }
    const input = { temperatureK: field(270), specificHumidityKgPerKg: field(0.009) }
    const { column, condensate } = condenseStockColumn(input, { base, pressurePa, constants })
    const condensateAtBottom = condensate.liquidKgPerM2[bottom]
    expect(condensateAtBottom).toBeGreaterThan(0)
    expect(condensateAtBottom).toBeCloseTo(layerMass * (input.specificHumidityKgPerKg[bottom] - column.specificHumidityKgPerKg[bottom]), 14)
    const heatCapacity = stockMoistHeatCapacityJPerKgK(constants.specificHeatJPerKgK, base.specificHumidityKgPerKg[bottom]) * layerMass
    expect((column.temperatureK[bottom] - input.temperatureK[bottom]) * heatCapacity / stockVaporizationHeatJPerKg).toBeCloseTo(condensateAtBottom, 12)
    expect(sum(condensate.snowKgPerM2)).toBe(0)
    expect(input.specificHumidityKgPerKg[bottom]).toBe(0.009)
  })

  it('freezes at the untended skin and gives each snow stream its own sublimation allowance', () => {
    const input = { temperatureK: field(280), specificHumidityKgPerKg: field(0.001) }
    const base = { temperatureK: field(280), specificHumidityKgPerKg: field(0.003) }
    /** Place liquid condensate in the lowest layer and initialize the remaining fallout fields. */
    const drop = () => {
      const liquidKgPerM2 = field()
      liquidKgPerM2[bottom] = 0.3
      return { liquidKgPerM2, snowKgPerM2: field() }
    }
    const output = fallStockPrecipitation(input, drop(), drop(), { base, pressurePa, constants, skinTemperatureK: 270 })
    const heatCapacity = stockMoistHeatCapacityJPerKgK(constants.specificHeatJPerKgK, 0.003)
    const saturation = tetensSaturation(280, pressurePa * SIGMA_CENTERS[bottom], gasRatio)
    const sublimated = layerMass * 0.01 * (saturation.specificHumidity - 0.001)
      / (1 + stockSublimationHeatJPerKg / heatCapacity * saturation.derivativePerK)
    expect(output.convectivePrecipitationKgPerM2).toBeCloseTo(0.3 - sublimated, 14)
    expect(output.snowfallKgPerM2).toBeCloseTo(0.6 - 2 * sublimated, 14)
    expect(output.column.specificHumidityKgPerKg[bottom]).toBeCloseTo(0.001 + 2 * sublimated / layerMass, 15)
    const heat = 0.6 * (stockSublimationHeatJPerKg - stockVaporizationHeatJPerKg) - 2 * sublimated * stockSublimationHeatJPerKg
    expect(output.column.temperatureK[bottom]).toBeCloseTo(280 + heat / (layerMass * heatCapacity), 12)
  })

  it('leaves a negative fallout stream unchanged rather than converting or evaporating it', () => {
    const input = { temperatureK: field(270), specificHumidityKgPerKg: field(0.001) }
    const empty = { liquidKgPerM2: field(), snowKgPerM2: field() }
    const convective = { ...empty, liquidKgPerM2: field() }
    convective.liquidKgPerM2[bottom] = -0.05
    const output = fallStockPrecipitation(input, convective, empty,
      { base: input, pressurePa, constants, skinTemperatureK: 260 })
    expect(output.column).toEqual(input)
    expect(output.convectivePrecipitationKgPerM2).toBe(-0.05)
    expect(output.snowfallKgPerM2).toBe(0)
  })

  it('converts both streams in the lowest air layer before applying the skin temperature', () => {
    const input = { temperatureK: field(270), specificHumidityKgPerKg: field(0.001) }
    const convective = { liquidKgPerM2: field(), snowKgPerM2: field() }
    const stratiform = { liquidKgPerM2: field(), snowKgPerM2: field() }
    convective.liquidKgPerM2[bottom] = 0.5
    stratiform.liquidKgPerM2[bottom] = -0.5
    stratiform.liquidKgPerM2[bottom - 1] = 1
    const output = fallStockPrecipitation(input, convective, stratiform,
      { base: input, pressurePa, constants, skinTemperatureK: 280, evaporation: false })
    const heatCapacity = stockMoistHeatCapacityJPerKgK(constants.specificHeatJPerKgK, 0.001)
    const fusion = stockSublimationHeatJPerKg - stockVaporizationHeatJPerKg
    expect(output.column.temperatureK[bottom]).toBeCloseTo(270 - fusion / (layerMass * heatCapacity), 13)
    expect(output.snowfallKgPerM2).toBe(0)
    expect(output.convectivePrecipitationKgPerM2).toBe(0.5)
    expect(output.stratiformPrecipitationKgPerM2).toBe(0.5)
  })
})
