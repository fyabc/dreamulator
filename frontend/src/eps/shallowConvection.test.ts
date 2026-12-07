import { expect, it } from 'vitest'
import { tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn'
import { mixShallowConvectionColumn, shallowEntrainmentDiffusivityM2PerS } from './shallowConvection'

const forcing = { stepS: 900, surfacePressurePa: 100_000, sourceLayer: 5,
  gravityMPerS2: 9.81, gasConstantJPerKgK: 287, specificHeatJPerKgK: 1004 }

const column = [45_000, 55_000, 65_000, 75_000, 85_000, 95_000].map((pressurePa, index) => {
  const temperatureK = [250, 261, 269, 276, 283, 292][index]
  const { specificHumidity } = tetensSaturation(temperatureK, pressurePa, forcing.gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
  const humidity = specificHumidity * [0.5, 0.6, 0.9, 0.8, 0.65, 0.96][index]
  return { pressurePa, temperatureK, dryAirMassKgPerM2: 1000 + 2 * index, mixingRatioKgPerKg: humidity / (1 - humidity) }
})

it('uses positive exchange at cloud top for both signs of the documented factors', () => {
  expect(shallowEntrainmentDiffusivityM2PerS(0.6, 0.9)).toBeCloseTo(3, 12)
  expect(shallowEntrainmentDiffusivityM2PerS(0.9, 0.98)).toBeCloseTo(0.4, 12)
  expect(shallowEntrainmentDiffusivityM2PerS(0.9, 0.7)).toBeCloseTo(1, 12)
  expect(shallowEntrainmentDiffusivityM2PerS(0.8, 0.9)).toBe(0)
  expect(shallowEntrainmentDiffusivityM2PerS(0.6, 0.6)).toBe(0)
})

it('requires elapsed time and a source below the pressure cap', () => {
  expect(mixShallowConvectionColumn(column, { ...forcing, sourceLayer: 2 })).toBeUndefined()
  expect(() => mixShallowConvectionColumn(column, { ...forcing, sourceLayer: -1 })).toThrow(RangeError)
  expect(mixShallowConvectionColumn(column, { ...forcing, stepS: 0 })).toBeUndefined()
  expect(mixShallowConvectionColumn(column.slice(0, 3), { ...forcing, sourceLayer: 2, surfacePressurePa: 68_000 })).toBeUndefined()
})

it('ends redistribution at an elevated source and leaves the air below it unchanged', () => {
  const sourceLayer = 4
  const result = mixShallowConvectionColumn(column, { ...forcing, sourceLayer })
  const truncated = mixShallowConvectionColumn(column.slice(0, sourceLayer + 1), { ...forcing, sourceLayer })
  if (!result || !truncated) throw new Error('Expected an active elevated source')
  expect(result.layers.slice(0, sourceLayer + 1)).toEqual(truncated.layers)
  expect(result.warmingK[sourceLayer]).not.toBe(0)
  expect(result.layers[sourceLayer + 1]).toBe(column[sourceLayer + 1])
  expect(result.warmingK[sourceLayer + 1]).toBe(0)
})

it.each([450, 900, 1800])('redistributes heat and water without a net source at %i seconds', stepS => {
  const snapshot = structuredClone(column)
  const result = mixShallowConvectionColumn(column, { ...forcing, stepS })
  if (!result) throw new Error('Expected an active shallow column')
  expect(column).toEqual(snapshot)
  expect(result.layers[0]).toEqual(column[0])
  expect(result.layers[1].mixingRatioKgPerKg).toBeGreaterThan(column[1].mixingRatioKgPerKg)
  const bottom = column.length - 1
  expect(result.layers[bottom].mixingRatioKgPerKg).toBeLessThan(column[bottom].mixingRatioKgPerKg)
  expect(result.warmingK[2]).toBeLessThan(0)
  expect(result.warmingK[bottom]).toBeGreaterThan(0)
  let heatResidualJPerM2 = 0
  let waterResidualKgPerM2 = 0
  for (const [index, layer] of result.layers.entries()) {
    expect(layer.mixingRatioKgPerKg).toBeGreaterThanOrEqual(0)
    heatResidualJPerM2 += layer.dryAirMassKgPerM2 * forcing.specificHeatJPerKgK * result.warmingK[index]
    waterResidualKgPerM2 += layer.dryAirMassKgPerM2 * (layer.mixingRatioKgPerKg - column[index].mixingRatioKgPerKg)
  }
  expect(Math.abs(heatResidualJPerM2)).toBeLessThan(3e-7)
  expect(Math.abs(waterResidualKgPerM2)).toBeLessThan(1e-13)
})
