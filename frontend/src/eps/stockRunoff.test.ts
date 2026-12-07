import { expect, it } from 'vitest'
import { createT21SpectralTransform } from './spectralTransform'
import { createStockRunoffRouting } from './stockRunoff'

it('uses old river storage and conserves area-weighted water as it crosses a latitude and wraps in longitude', () => {
  const radiusM = 6_371_000
  const transform = createT21SpectralTransform(radiusM)
  const { grid } = transform
  const mask = new Uint8Array(grid.points)
  const point = grid.longitudesRad.length - 1
  mask[point] = 1
  const geopotential = new Float64Array(grid.points)
  geopotential[point] = 1000
  const routing = createStockRunoffRouting(grid, radiusM, mask, geopotential)
  const initial = new Float64Array(grid.points)
  const localOverflow = initial.slice()
  localOverflow[point] = 10
  const first = routing.advance(initial, localOverflow, 900)
  expect(first.riverWaterKgPerM2[point]).toBe(10)
  expect(transform.areaMean(first.oceanRunoffKgPerM2)).toBe(0)
  const second = routing.advance(first.riverWaterKgPerM2, initial, 900)
  expect(second.oceanRunoffKgPerM2[0]).toBeGreaterThan(0)
  expect(second.oceanRunoffKgPerM2[point + grid.longitudesRad.length]).toBeGreaterThan(0)
  expect(second.riverWaterKgPerM2[point]).toBeLessThan(10)
  expect(transform.areaMean(second.oceanRunoffKgPerM2) + transform.areaMean(second.riverWaterKgPerM2))
    .toBeCloseTo(transform.areaMean(localOverflow), 15)
})

it('raises interior pits until a descending route reaches the coast', () => {
  const radiusM = 6_371_000
  const { grid } = createT21SpectralTransform(radiusM)
  const mask = new Uint8Array(grid.points).fill(1)
  mask[0] = 0
  const routing = createStockRunoffRouting(grid, radiusM, mask, new Float64Array(grid.points))
  const point = grid.longitudesRad.length / 2 + grid.longitudesRad.length * 4
  expect(routing.eastPerS[point] > 0 || routing.eastPerS[point - 1] < 0
    || routing.southPerS[point] > 0 || routing.southPerS[point - grid.longitudesRad.length] < 0).toBe(true)
})
