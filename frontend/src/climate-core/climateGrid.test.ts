import { describe, expect, it } from 'vitest'
import { averageClimateGrid } from './climateGrid'
import { solveOrogenCirculation } from './orogenCirculation'

describe('spherical climate grid averages', () => {
  const columns = 360
  const points = columns * 180

  it('preserves the exact endpoints of a land fraction across every latitude', () => {
    for (const value of [0, 1]) {
      const coarse = averageClimateGrid(new Float64Array(points).fill(value), columns, 3)
      expect(coarse.every(x => x === value)).toBe(true)
    }
  })

  it('weights mixed cells by their latitude and preserves signed fields', () => {
    const grid = new Float64Array(8 * 4)
    grid.fill(-2, 0, 8)
    grid.fill(1, 8, 16)
    const polar = Math.cos(3 * Math.PI / 8)
    const inner = Math.cos(Math.PI / 8)
    expect(averageClimateGrid(grid, 8, 2)[0]).toBeCloseTo((inner - 2 * polar) / (inner + polar), 14)
  })

  it('keeps all twelve months of circulation finite over a southern land cap', () => {
    const landFraction = new Float64Array(points).fill(1, points / 2)
    const wind = solveOrogenCirculation({
      columns, landFraction, meanLandHeightKm: landFraction,
      // A strong equator-to-pole gradient puts the southern pressure belt entirely on land.
      monthlyNearSurfaceC: Float64Array.from({ length: points * 12 }, (_, i) => {
        const latitude = 89.5 - Math.floor((i % points) / columns)
        return 30 - 0.016 * latitude ** 2
      }),
    })
    for (const field of [wind.eastMs, wind.northMs, wind.pressureHpa, wind.convergencePerS]) {
      expect(field.every(Number.isFinite)).toBe(true)
    }
  })
})
