import { describe, expect, it } from 'vitest'
import { HELD_SUAREZ_CONFIG as constants } from './heldSuarez'
import { SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { convectStockColumn } from './stockConvection'

const pressurePa = 100_000
const mass = pressurePa * SIGMA_LAYER_WIDTH / constants.gravityMPerS2
/** Sum a convective column's test profile. */
const sum = (profile: Float64Array) => profile.reduce((total, value) => total + value, 0)
/** Convert a fixture profile to float64 storage. */
const from = (values: readonly number[]) => new Float64Array(values)

/** Construct a stock column fixture with prescribed convective moisture supply. */
function columnWithSupply(upperSupplyKgPerM2: number, bottomSupplyKgPerM2: number) {
  const temperatureK = from([204, 212, 221, 230, 239, 248, 257, 267, 277, 285])
  const specificHumidityKgPerKg = from([0.00005, 0.00009, 0.00017, 0.00035, 0.00062, 0.0011, 0.0023, 0.004, 0.007, 0.012])
  const transportSupplyKgPerM2 = temperatureK.map((_, level) => level === 9 ? -0.07 : upperSupplyKgPerM2)
  const waterSupplyKgPerM2 = temperatureK.map((_, level) => level === 9 ? bottomSupplyKgPerM2 : upperSupplyKgPerM2)
  const beforeHumidity = specificHumidityKgPerKg.map((humidity, level) => humidity
    - (waterSupplyKgPerM2[level] - transportSupplyKgPerM2[level]) / mass)
  return { pressurePa, physicalSpanS: 1_800,
    base: { temperatureK, specificHumidityKgPerKg: beforeHumidity }, predicted: { temperatureK, specificHumidityKgPerKg },
    surface: { skinTemperatureK: 300, saturationSpecificHumidityKgPerKg: 0.022 }, transportSupplyKgPerM2, waterSupplyKgPerM2 }
}

describe('original-order T21 convection', () => {
  it('withdraws the full signed supply within the deep cloud and returns vapor and rain', () => {
    const input = columnWithSupply(-0.02, 0.9)
    const deep = convectStockColumn(input, constants)
    expect(deep.kind).toBe('deep')
    expect(deep.cloudLayerFlags[9]).toBe(1)
    expect(deep.column.temperatureK[9]).toBeGreaterThan(input.predicted.temperatureK[9])
    const rainfall = sum(deep.condensate.liquidKgPerM2)
    expect(rainfall).toBeGreaterThan(0)
    const columnVaporRemoved = mass * (sum(input.predicted.specificHumidityKgPerKg) - sum(deep.column.specificHumidityKgPerKg))
    expect(columnVaporRemoved).toBeCloseTo(rainfall, 11)
  })

  it('uses shallow diffusion without rain when the same unstable column has negative net supply', () => {
    const input = columnWithSupply(-1, 0.01)
    const shallow = convectStockColumn(input, constants)
    expect(shallow.kind).toBe('shallow')
    expect(shallow.column.specificHumidityKgPerKg[9]).toBeLessThan(input.predicted.specificHumidityKgPerKg[9])
    expect(sum(shallow.column.specificHumidityKgPerKg)).toBeCloseTo(sum(input.predicted.specificHumidityKgPerKg), 15)
    expect(sum(shallow.column.temperatureK)).toBeCloseTo(sum(input.predicted.temperatureK), 11)
    expect(sum(shallow.condensate.liquidKgPerM2)).toBe(0)
    expect(shallow.cloudLayerFlags.some(Boolean)).toBe(false)
  })

  it('does not start a parcel without a positive source layer', () => {
    const input = columnWithSupply(-0.02, 0)
    const result = convectStockColumn(input, constants)
    expect(result.kind).toBe('none')
    expect(result.column).toBe(input.predicted)
  })
})
