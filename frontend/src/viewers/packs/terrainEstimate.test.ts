import { describe, expect, it } from 'vitest'
import { estimateBrowserSeconds, estimateRefinementSeconds, estimateRepositorySeconds, repositoryTileCount } from './terrainEstimate'

describe('refinement runtime estimate', () => {
  it('matches the measured local reference at 120 km on the reference laptop GPU', () => {
    const estimate = estimateRefinementSeconds(120, 'local', 'NVIDIA GeForce RTX 3060 Laptop GPU')
    expect(estimate).not.toBeNull()
    expect(estimate!.seconds).toBeCloseTo(13.8, 1)
    expect(estimate!.band).toBe(0.35)
  })

  it('grows with the selection and scales with the device class', () => {
    const small = estimateRefinementSeconds(60, 'local', 'RTX 3060 Laptop GPU')!
    const large = estimateRefinementSeconds(240, 'local', 'RTX 3060 Laptop GPU')!
    expect(large.seconds).toBeGreaterThan(small.seconds)
    const fast = estimateRefinementSeconds(120, 'local', 'RTX 4090')!
    const reference = estimateRefinementSeconds(120, 'local', 'RTX 3060 Laptop GPU')!
    expect(fast.seconds).toBeLessThan(reference.seconds)
    expect(estimateRefinementSeconds(120, 'local', 'Intel xe-lpg')!.seconds).toBeGreaterThan(reference.seconds)
  })

  it('uses measured stage costs for the Xe-LPG browser and omits estimates for unknown devices', () => {
    const tiles = { coarse: 2, base: 114, decoder: 9 }
    expect(estimateBrowserSeconds(tiles, 'Intel xe-lpg')!.seconds).toBeCloseTo(118, 0)
    expect(estimateBrowserSeconds(tiles, 'other GPU')).toBeNull()
    expect(estimateRefinementSeconds(120, 'local', null)!.band).toBe(0.5)
  })

  it('rejects invalid spans', () => {
    expect(estimateRefinementSeconds(0, 'local')).toBeNull()
    expect(estimateRefinementSeconds(Number.NaN, 'webgpu')).toBeNull()
  })

  it('charges per repository tile, so the input grid size alone does not set the time', () => {
    // 73 km at 30 m reads a 9-cell grid: 3x3 tiles of ~1k px a side, ~4 min measured.
    const small = estimateRepositorySeconds({ cells: 9, coarseKm: 7.86, tierM: 30 }, 'RTX 3060 Laptop GPU')!
    expect(small.seconds).toBeGreaterThan(180)
    expect(small.seconds).toBeLessThan(320)
    // 172 km reads 22 cells: 6x6 tiles, four the work of the 73 km selection.
    const large = estimateRepositorySeconds({ cells: 22, coarseKm: 7.86, tierM: 30 }, 'RTX 3060 Laptop GPU')!
    expect(large.seconds).toBeCloseTo(small.seconds * 4, 0)
    expect(estimateRepositorySeconds({ cells: 0, coarseKm: 7.86, tierM: 30 })).toBeNull()
  })

  it('reproduces the measured reference runs through the per-pixel fit', () => {
    const fit = (megapixels: number) => 7.7 + 3.74 * megapixels
    expect(fit(1.64)).toBeCloseTo(13.8, 0)
    expect(fit(7.93)).toBeCloseTo(37.3, 0)
  })

  it('counts rectangular repository tiles per axis from the fractional output extent', () => {
    expect(repositoryTileCount(12, 12)).toBe(9)
    // A 281x319 km 90m window spans 12.22 x 13.87 coarse cells: 4 x 4 tiles, not 3 x 4.
    expect(repositoryTileCount(12.22, 13.87)).toBe(16)
    expect(repositoryTileCount(12.22)).toBe(16)
    const rect = estimateRepositorySeconds({ cells: 12.22, cellsY: 16.1, coarseKm: 23, tierM: 90 }, 'RTX 3060 Laptop GPU')!
    const square = estimateRepositorySeconds({ cells: 12.22, coarseKm: 23, tierM: 90 }, 'RTX 3060 Laptop GPU')!
    expect(repositoryTileCount(12.22, 16.1)).toBe(20)
    expect(rect.seconds).toBeGreaterThan(square.seconds)
  })

  it('estimates a rectangular window from its area-equivalent span', () => {
    const rect = estimateRefinementSeconds(281, 'local', 'RTX 3060 Laptop GPU', 319)!
    const equivalent = estimateRefinementSeconds(Math.sqrt(281 * 319), 'local', 'RTX 3060 Laptop GPU')!
    expect(rect.seconds).toBeCloseTo(equivalent.seconds, 6)
  })
})
