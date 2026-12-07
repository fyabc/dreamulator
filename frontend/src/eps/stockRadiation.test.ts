import { describe, expect, it } from 'vitest'
import { radiativePaths } from './radiativePaths'
import { solveStockLongwaveColumn, stockClearLongwavePath } from './stockLongwave'
import { solveStockShortwaveColumn } from './stockShortwave'

const profile = {
  interfacePressurePa: Float64Array.of(0, 50_000, 100_000), layerTemperatureK: Float64Array.of(260, 275),
  waterVaporMassFraction: new Float64Array(2), ozoneMassFraction: new Float64Array(2), gravityMPerS2: 9.80665,
}

describe('stock longwave', () => {
  it('bounds clear paths and removes the CO₂ contribution when the wet overlap reaches zero', () => {
    expect(stockClearLongwavePath(0, 0, 0, 0)).toBe(1 - 1e-6)
    expect(stockClearLongwavePath(1000, 0, 0, 0.024)).toBe(1e-6)
    expect(stockClearLongwavePath(1, 20, 0, 0.024)).toBeLessThan(stockClearLongwavePath(1, 0, 0, 0.024))
    expect(stockClearLongwavePath(40, 20, 0, 0)).toBe(stockClearLongwavePath(40, 0, 0, 0))
  })

  it('reflects surface longwave at atmospheric interfaces but not at the bottom budget interface', () => {
    const surfaceTemperatureK = 269
    const column = { ...profile, surfaceTemperatureK, waterContinuumPerGPerCm2: 0, carbonDioxideMoleFraction: 400e-6 }
    const black = solveStockLongwaveColumn({ ...column, surfaceEmissivity: 1 })
    const gray = solveStockLongwaveColumn({ ...column, surfaceEmissivity: 0.98 })
    const emitted = 5.67e-8 * surfaceTemperatureK ** 4
    expect(gray.downwardWPerM2).toEqual(black.downwardWPerM2)
    expect(gray.upwardWPerM2[2]).toBe(0.98 * emitted)
    const topPath = stockClearLongwavePath(0, (100_000 / (2 * profile.gravityMPerS2)) * 100 * 400e-6 * (0.0440098 / 0.0289644) / 1.9635, 0, 0)
    expect(gray.upwardWPerM2[0] - black.upwardWPerM2[0]).toBeCloseTo(0.02 * (gray.downwardWPerM2[2] - emitted) * topPath, 11)
  })
})

describe('stock shortwave', () => {
  const paths = radiativePaths({ ...profile, carbonDioxideMassFraction: 0 })
  const forcing = { incomingShortwaveWPerM2: 1000, zenithCosine: 0.5, visibleIrradianceFraction: 0.5,
    visibleSurfaceAlbedo: 0.1, nearInfraredSurfaceAlbedo: 0.1, rayleighSpectralScale: 100_000 / 101_100 }

  it('scatters Rayleigh light in the lowest layer and suppresses it in the overcast fraction', () => {
    const clear = solveStockShortwaveColumn(paths, forcing)
    const overcast = { layerCloudFraction: Float64Array.of(0, 1), inCloudLiquidWaterPathKgPerM2: Float64Array.of(0, 0.02) }
    const cloudy = solveStockShortwaveColumn(paths, forcing, overcast)
    const cloudyWithoutRayleigh = solveStockShortwaveColumn(paths, { ...forcing, rayleighSpectralScale: 0 }, overcast)
    expect(clear.downwardWPerM2[0]).toBe(clear.downwardWPerM2[1])
    expect(clear.downwardWPerM2[1]).toBeGreaterThan(clear.downwardWPerM2[2])
    expect(cloudy.upwardWPerM2).toEqual(cloudyWithoutRayleigh.upwardWPerM2)
    expect(cloudy.layerHeatingWPerM2).toEqual(cloudyWithoutRayleigh.layerHeatingWPerM2)
  })

  it('limits the liquid water path and ignores sub-threshold incident flux', () => {
    const opaque = { layerCloudFraction: Float64Array.of(0.7, 0.7), inCloudLiquidWaterPathKgPerM2: Float64Array.of(1, 1) }
    const extraWater = { ...opaque, inCloudLiquidWaterPathKgPerM2: Float64Array.of(2, 5) }
    expect(solveStockShortwaveColumn(paths, forcing, extraWater)).toEqual(solveStockShortwaveColumn(paths, forcing, opaque))
    const dusk = solveStockShortwaveColumn(paths, { ...forcing, incomingShortwaveWPerM2: 1e-6 }, opaque)
    expect(dusk.downwardWPerM2).toEqual(new Float64Array(3))
  })
})
