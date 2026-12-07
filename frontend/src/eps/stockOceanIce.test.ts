import { describe, expect, it } from 'vitest'
import { createStockOceanIce } from './stockOceanIce'
import { snowFusionHeatJPerKg } from './precipitationPhase'
import { seawaterFreezingTemperatureK, seaIceDensityKgPerM3 } from './seaIce'
import { slabHeatCapacityJPerM2K } from './slabOcean'

const freeze = seawaterFreezingTemperatureK
const stepS = 900
/** Pack the given ice or ocean fixture values into a float64 array. */
const field = (...values: number[]) => Float64Array.from(values)

describe('stock ice and mixed layer handoff', () => {
  it('allows an open-water crossing before using the old mixed-layer temperature to return a signed residual', () => {
    const model = createStockOceanIce({ landMask: new Uint8Array(2), weights: field(1, 1), mixedLayerDepthM: field(50, 50),
      iceStepS: stepS, oceanStepS: stepS })
    const start = { skinTemperatureK: field(freeze + 0.001, 300), mixedLayerTemperatureK: field(freeze + 0.001, 300),
      thicknessM: field(0, 0), compactness: field(0, 0), atmosphereIceFraction: field(0, 0), snowWaterKgPerM2: field(0, 0),
      pendingHeatToIceWPerM2: field(0, 0) }
    const forcing = { netSurfaceHeatWPerM2: field(-600, -40), snowfallKgPerM2PerS: field(0, 0) }
    const first = model.advance(start, forcing).state
    expect(first.skinTemperatureK).toEqual(start.mixedLayerTemperatureK)
    expect(first.mixedLayerTemperatureK[0]).toBeLessThan(freeze)
    expect(first.thicknessM[0]).toBe(0)
    expect(first.pendingHeatToIceWPerM2[0]).toBe(0)
    const second = model.advance(first, forcing).state
    expect(second.mixedLayerTemperatureK[0]).toBe(freeze)
    expect(second.thicknessM[0]).toBeGreaterThan(0)
    expect(second.pendingHeatToIceWPerM2[0]).toBeCloseTo((first.mixedLayerTemperatureK[0] - freeze) * slabHeatCapacityJPerM2K(50) / stepS, 9)
    expect(second.skinTemperatureK[0]).toBe(first.mixedLayerTemperatureK[0])
  })

  it('carries the cap heat into the ocean flux with the same Gaussian-area weighting and keeps the exported cover separate', () => {
    const model = createStockOceanIce({ landMask: new Uint8Array(2), weights: field(1, 3), mixedLayerDepthM: field(50, 50),
      iceStepS: stepS, oceanStepS: stepS })
    const start = { skinTemperatureK: field(269, freeze), mixedLayerTemperatureK: field(freeze, freeze),
      thicknessM: field(8.9999, 0.02), compactness: field(0.6, 0.01), atmosphereIceFraction: field(1, 0), snowWaterKgPerM2: field(0, 0),
      pendingHeatToIceWPerM2: field(-350, 0) }
    const result = model.advance(start, { netSurfaceHeatWPerM2: field(-600, 5), snowfallKgPerM2PerS: field(0, 0) })
    expect(result.state.thicknessM[0]).toBe(9)
    expect(result.limitedIceHeatWPerM2[0]).toBeGreaterThan(0)
    expect(result.limitedIceHeatWPerM2[0] + 3 * result.limitedIceHeatWPerM2[1]).toBeCloseTo(0, 10)
    expect(result.state.pendingHeatToIceWPerM2[1]).toBeLessThan(0)
    expect(result.state.thicknessM[1]).toBeGreaterThan(0)
    expect(result.state.atmosphereIceFraction).toEqual(field(1, 0))
    expect(result.thinIceAdditionalHeatJPerM2).toEqual(field(0, 5 * stepS))
    expect(result.maximumIceHeatResidualJPerM2).toBeLessThan(1e-6)
  })

  it('melts only positive snowfall on open water and follows the signed snow balance on ice', () => {
    const model = createStockOceanIce({ landMask: new Uint8Array(4), weights: field(1, 1, 1, 1), mixedLayerDepthM: field(50, 50, 50, 50),
      iceStepS: stepS, oceanStepS: stepS })
    const start = { skinTemperatureK: field(280, 280, freeze, freeze), mixedLayerTemperatureK: field(280, 280, freeze, freeze),
      thicknessM: field(0, 0, 0.05, 0.05), compactness: field(0, 0, 0.6, 0.6), atmosphereIceFraction: field(0, 0, 1, 1),
      snowWaterKgPerM2: field(0, 0, 0, 1), pendingHeatToIceWPerM2: field(0, 0, 0, 0) }
    const halfMeltWPerM2 = 0.5 * snowFusionHeatJPerKg / stepS
    const result = model.advance(start, { netSurfaceHeatWPerM2: field(0, 0, -3 * halfMeltWPerM2, halfMeltWPerM2),
      snowfallKgPerM2PerS: field(-1 / stepS, 1 / stepS, -1 / stepS, 0) })
    expect(result.oceanHeatWPerM2[0]).toBe(0)
    expect(result.oceanHeatWPerM2[1]).toBeCloseTo(-snowFusionHeatJPerKg / stepS, 12)
    expect(result.snowMeltKgPerM2).toEqual(field(0, 1, 0, 0.5))
    expect(result.state.snowWaterKgPerM2).toEqual(field(0, 0, -1, 0.5))
    expect(result.maximumIceSnowResidualKgPerM2).toBeLessThan(1e-12)
    expect(result.maximumIceHeatResidualJPerM2).toBeLessThan(1e-6)
  })

  it('distinguishes native thin-ice cooling and the trace-ice cutoff from roundoff', () => {
    const model = createStockOceanIce({ landMask: new Uint8Array(2), weights: field(1, 1), mixedLayerDepthM: field(50, 50),
      iceStepS: stepS, oceanStepS: stepS })
    const start = { skinTemperatureK: field(freeze, freeze), mixedLayerTemperatureK: field(freeze, freeze),
      thicknessM: field(0.05, 0), compactness: field(0.5, 0), atmosphereIceFraction: field(1, 0), snowWaterKgPerM2: field(5, 0),
      pendingHeatToIceWPerM2: field(0, 0) }
    const traceIceHeatJPerM2 = 0.5e-9 * 328_000 * seaIceDensityKgPerM3
    const result = model.advance(start, { netSurfaceHeatWPerM2: field(-100, -traceIceHeatJPerM2 / stepS),
      snowfallKgPerM2PerS: field(1 / stepS, 0) })
    expect(result.state.thicknessM[1]).toBe(0)
    expect(result.cutoffIceHeatJPerM2[1]).toBeCloseTo(traceIceHeatJPerM2, 14)
    expect(result.thinIceAdditionalHeatJPerM2).toEqual(field(-100 * stepS, 0))
    expect(result.floodedSnowKgPerM2[0]).toBeGreaterThan(0)
    expect(result.maximumIceHeatResidualJPerM2).toBeLessThan(1e-6)
    expect(result.maximumIceSnowResidualKgPerM2).toBeLessThan(1e-12)
  })
})
