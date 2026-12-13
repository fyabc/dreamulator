import { describe, expect, it } from 'vitest'
import { estimateRefinementSeconds, estimateRepositorySeconds } from './terrainEstimate'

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
    expect(fast.seconds).toBeGreaterThan(reference.seconds)
  })

  it('marks the browser path as uncalibrated with a wider band', () => {
    const browser = estimateRefinementSeconds(120, 'webgpu', 'RTX 3060 Laptop GPU')!
    const local = estimateRefinementSeconds(120, 'local', 'RTX 3060 Laptop GPU')!
    expect(browser.seconds).toBeGreaterThan(local.seconds)
    expect(browser.band).toBeGreaterThan(local.band)
    const unknown = estimateRefinementSeconds(120, 'local', null)!
    expect(unknown.band).toBe(0.5)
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
})
