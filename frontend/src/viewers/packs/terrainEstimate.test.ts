import { describe, expect, it } from 'vitest'
import { estimateBrowserSeconds, estimateRefinementSeconds, estimateRepositorySeconds, repositoryBudget } from './terrainEstimate'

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
    const small = estimateRepositorySeconds(9, 'RTX 3060 Laptop GPU')!
    expect(small.seconds).toBeGreaterThan(180)
    expect(small.seconds).toBeLessThan(320)
    const large = estimateRepositorySeconds(36, 'RTX 3060 Laptop GPU')!
    expect(large.seconds).toBeCloseTo(small.seconds * 4, 0)
    expect(estimateRepositorySeconds(0)).toBeNull()
    expect(estimateRepositorySeconds(null)).toBeNull()
  })

  it('reproduces the measured reference runs through the per-pixel fit', () => {
    const fit = (megapixels: number) => 7.7 + 3.74 * megapixels
    expect(fit(1.64)).toBeCloseTo(13.8, 0)
    expect(fit(7.93)).toBeCloseTo(37.3, 0)
  })

  it('counts the same fixed tiles as the worker and subtracts only matching chart coordinates', () => {
    const window = { lat: -19.72, lon: -139.52, radiusKm: 6816.97, spanXKm: 55, spanYKm: 58 }
    const tiles = [177, 178, 179].flatMap(row => [152, 153, 154].map(col => ({ chartId: 'eq', row, col })))
    expect(repositoryBudget({ ...window, radiusKm: 6371 }, 7.86, []).covered).toBe(4)
    expect(repositoryBudget(window, 7.86, [])).toEqual({ covered: 9, cached: 0, missing: 9 })
    expect(repositoryBudget(window, 7.86, undefined)).toEqual({ covered: 9, cached: null, missing: null })
    const partial = [...tiles.slice(0, 4), { ...tiles[4], chartId: 'mid_s' }, { ...tiles[4], row: 180 }]
    expect(repositoryBudget(window, 7.86, partial)).toEqual({ covered: 9, cached: 4, missing: 5 })
    expect(repositoryBudget(window, 7.86, tiles)).toEqual({ covered: 9, cached: 9, missing: 0 })
  })

  it('estimates a rectangular window from its area-equivalent span', () => {
    const rect = estimateRefinementSeconds(281, 'local', 'RTX 3060 Laptop GPU', 319)!
    const equivalent = estimateRefinementSeconds(Math.sqrt(281 * 319), 'local', 'RTX 3060 Laptop GPU')!
    expect(rect.seconds).toBeCloseTo(equivalent.seconds, 6)
  })
})
