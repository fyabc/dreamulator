import { describe, expect, it } from 'vitest'
import { radiativePaths } from './radiativePaths'
import { createStockLongwaveBoundaryPlan, solveStockLongwaveColumn, stockClearLongwavePath } from './stockLongwave'
import { createStockShortwaveColumnPlan, solveStockShortwaveColumn } from './stockShortwave'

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

  it('reuses fixed optics across an inversion and returns the exact boundary heat fluxes', () => {
    const input = { ...profile, surfaceTemperatureK: 269, surfaceEmissivity: .98,
      waterContinuumPerGPerCm2: .024, carbonDioxideMoleFraction: 362e-6,
      waterVaporMassFraction: Float64Array.of(.0001, .002),
      cloud: { layerCloudFraction: Float64Array.of(.4, .15), optics: { kind: 'gray' as const, emissivity: .85 } } }
    const reuse = createStockLongwaveBoundaryPlan(input)
    for (const [surfaceTemperatureK, layerTemperatureK] of [
      [249, Float64Array.of(257, 265)], [290, Float64Array.of(232, 285)], [269, profile.layerTemperatureK],
    ] as const) {
      const full = solveStockLongwaveColumn({ ...input, surfaceTemperatureK, layerTemperatureK })
      const cached = reuse(layerTemperatureK, surfaceTemperatureK)
      expect(cached.outgoingAtTopWm2).toBe(full.outgoingAtTopWPerM2)
      expect(cached.downwardAtSurfaceWm2).toBe(full.downwardWPerM2[2])
      expect(cached.surfaceHeatingWm2).toBe(full.surfaceHeatingWPerM2)
      expect(cached.atmosphericHeatingWm2 + cached.surfaceHeatingWm2).toBeCloseTo(-cached.outgoingAtTopWm2, 12)
    }
  })

  it('keeps the reduced isothermal slab budget closed for changing surface temperatures', () => {
    const solve = createStockLongwaveBoundaryPlan({ ...profile, surfaceTemperatureK: 270, surfaceEmissivity: .98,
      waterContinuumPerGPerCm2: .024, carbonDioxideMoleFraction: 362e-6,
      waterVaporMassFraction: Float64Array.of(.0001, .002) }, 'isothermal')
    const cooler = solve(profile.layerTemperatureK, 249)
    const warmer = solve(profile.layerTemperatureK, 290)
    expect(warmer.downwardAtSurfaceWm2).toBe(cooler.downwardAtSurfaceWm2)
    expect(warmer.outgoingAtTopWm2).toBeGreaterThan(cooler.outgoingAtTopWm2)
    expect(warmer.surfaceHeatingWm2 + warmer.atmosphericHeatingWm2).toBeCloseTo(-warmer.outgoingAtTopWm2, 12)
  })
})

describe('stock shortwave', () => {
  const paths = radiativePaths({ ...profile, carbonDioxideMassFraction: 0 })
  const forcing = { incomingShortwaveWPerM2: 1000, zenithCosine: 0.5, visibleIrradianceFraction: 0.5,
    visibleSurfaceAlbedo: 0.1, nearInfraredSurfaceAlbedo: 0.1, rayleighSpectralScale: 100_000 / 101_100 }

  it('matches independently reflected land, water and ice fluxes under the same clouds', () => {
    const cloud = { layerCloudFraction: Float64Array.of(.35, .6), inCloudLiquidWaterPathKgPerM2: Float64Array.of(.03, .07) }
    const plan = createStockShortwaveColumnPlan(2, paths.airColumnKgPerM2, forcing.zenithCosine, forcing.rayleighSpectralScale, cloud)
    const tiles = [
      { areaFraction: .2, visibleAlbedo: .25, nearInfraredAlbedo: .3 },
      { areaFraction: .3, visibleAlbedo: .08, nearInfraredAlbedo: .1 },
      { areaFraction: .5, visibleAlbedo: .75, nearInfraredAlbedo: .5 },
    ]
    const independent = tiles.map(tile => plan(paths,
      { ...forcing, visibleSurfaceAlbedo: tile.visibleAlbedo, nearInfraredSurfaceAlbedo: tile.nearInfraredAlbedo }))
    const combined = plan(paths, forcing, tiles)
    for (const name of ['upwardWPerM2', 'downwardWPerM2', 'layerHeatingWPerM2'] as const) {
      combined[name].forEach((value, level) => {
        const reference = tiles.reduce((sum, tile, i) => sum + tile.areaFraction * independent[i][name][level], 0)
        expect(value).toBeCloseTo(reference, 10)
      })
    }
    expect(combined.tileHeatingWPerM2).toBeDefined()
    const total = tiles.reduce((sum, tile, i) => sum + tile.areaFraction * combined.tileHeatingWPerM2![i], 0)
    expect(total).toBeCloseTo(combined.surfaceHeatingWPerM2, 10)
  })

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
