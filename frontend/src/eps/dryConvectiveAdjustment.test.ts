import { describe, expect, it } from 'vitest'
import { adjustDryConvectionColumn } from './dryConvectiveAdjustment'

const surfacePressurePa = 100_000
const kappa = 287 / 1004
const pressuresPa = [20_000, 40_000, 60_000, 80_000, 95_000]
const pressureFactors = pressuresPa.map(pressure => (pressure / surfacePressurePa) ** kappa)

/** Convert prescribed potential temperatures to grid-layer test temperatures. */
function makeColumn(potentialTemperaturesK: readonly number[]) {
  return potentialTemperaturesK.map((theta, index) => ({
    pressurePa: pressuresPa[index], temperatureK: theta * pressureFactors[index],
    dryAirMassKgPerM2: 600 + 200 * index, mixingRatioKgPerKg: 0.001 * index,
  }))
}

describe('dry convective adjustment', () => {
  it('leaves an already stable column unchanged, including its humidity gradients', () => {
    const column = makeColumn([340, 330, 320, 310, 300])
    expect(adjustDryConvectionColumn(column, surfacePressurePa, kappa)).toBeUndefined()
  })

  it('merges an unstable pair into an adjacent layer while leaving stable boundaries alone', () => {
    const column = makeColumn([350, 310, 305, 340, 300])
    const adjusted = adjustDryConvectionColumn(column, surfacePressurePa, kappa)!
    const theta = adjusted.layers.map((layer, index) => layer.temperatureK / pressureFactors[index])
    expect(adjusted.layers[0]).toBe(column[0])
    expect(adjusted.layers[4]).toBe(column[4])
    expect(theta[1]).toBeCloseTo(theta[2], 12)
    expect(theta[2]).toBeCloseTo(theta[3], 12)
    expect(theta[0]).toBeGreaterThan(theta[1])
    expect(theta[3]).toBeGreaterThan(theta[4])
    expect(adjusted.layers[1].mixingRatioKgPerKg).toBeCloseTo((0.8 + 2 + 3.6) / 3000, 14)
    const heatResidual = adjusted.warmingK.reduce((sum, warmingK, index) => sum + warmingK * column[index].dryAirMassKgPerM2, 0)
    const waterResidual = adjusted.layers.reduce((sum, layer, index) => sum + layer.dryAirMassKgPerM2
      * (layer.mixingRatioKgPerKg - column[index].mixingRatioKgPerKg), 0)
    expect(Math.abs(heatResidual)).toBeLessThan(1e-9)
    expect(Math.abs(waterResidual)).toBeLessThan(1e-14)
  })

  it('keeps separate unstable pairs from exchanging water through a stable interface', () => {
    const column = makeColumn([330, 340, 303, 310, 295])
    const adjusted = adjustDryConvectionColumn(column, surfacePressurePa, kappa)!
    expect(adjusted.layers[0].mixingRatioKgPerKg).toBeCloseTo(0.8 / 1400, 14)
    expect(adjusted.layers[1].mixingRatioKgPerKg).toBe(adjusted.layers[0].mixingRatioKgPerKg)
    expect(adjusted.layers[2].mixingRatioKgPerKg).toBeCloseTo(5.6 / 2200, 14)
    expect(adjusted.layers[3].mixingRatioKgPerKg).toBe(adjusted.layers[2].mixingRatioKgPerKg)
    expect(adjusted.layers[4]).toBe(column[4])
  })

  it('rejects a reversed column or negative mixing ratio', () => {
    const column = makeColumn([340, 330, 320])
    expect(() => adjustDryConvectionColumn([...column].reverse(), surfacePressurePa, kappa)).toThrow(RangeError)
    expect(() => adjustDryConvectionColumn([{ ...column[0], mixingRatioKgPerKg: -1 }], surfacePressurePa, kappa)).toThrow(RangeError)
  })
})
