import { expect, test } from 'vitest'
import { solveOrogenOcean } from './orogenOcean.ts'

test('limits overturning to open water and balances heat over fractional sea area', () => {
  const columns = 12
  const rows = 6
  const points = rows * columns
  const monthlySize = 12 * points
  const input = {
    columns,
    landFraction: Float64Array.from({ length: points }, (_, point) => {
      if (point % columns === 0) return 1
      return point === 1 ? 0.4 : 0
    }),
    monthlySeaLevelC: new Float64Array(monthlySize).fill(10),
    eastMs: new Float64Array(monthlySize),
    northMs: new Float64Array(monthlySize),
  }
  const open = solveOrogenOcean(input)
  expect(open.overturningWm2.some(value => value > 0)).toBe(true)
  const ice = new Float64Array(monthlySize)
  ice.fill(1, 0, points)
  const seasonal = solveOrogenOcean({ ...input, monthlySeaIceFraction: ice })

  expect(seasonal.monthlyWm2.subarray(0, points).every(value => value === 0)).toBe(true)
  expect(seasonal.monthlyWm2.subarray(points)).toEqual(open.monthlyWm2.subarray(points))
  expect(seasonal.monthlyEastMs).toEqual(open.monthlyEastMs)
  expect(seasonal.monthlyNorthMs).toEqual(open.monthlyNorthMs)
  const netHeat = seasonal.monthlyWm2.subarray(points, 2 * points)
    .reduce((sum, value, point) => sum + value * (1 - input.landFraction[point])
      * Math.sin(Math.PI * (Math.floor(point / columns) + 0.5) / rows), 0)
  expect(netHeat).toBeCloseTo(0, 9)
})
