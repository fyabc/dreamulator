import { expect, test } from 'vitest'
import { solveOrogenOcean } from './orogenOcean.ts'
import { balanceMixedLayerHeat } from './orogenOceanHeat.ts'

test('balances the actual water area without adding the correction under closed ice', () => {
  const heat = Float64Array.of(-60, 0, 20, 0)
  const area = Float64Array.of(0.5, 2, 1, 0)
  balanceMixedLayerHeat(heat, area, Float64Array.of(0, 1, 0.5, 0))
  expect(Array.from(heat)).toEqual([-50, 0, 25, 0])
  expect(heat.reduce((sum, value, i) => sum + value * area[i], 0)).toBe(0)
})

test.each([1, 0.999999])('keeps the heat correction finite with ice cover %s', cover => {
  const heat = Float64Array.of(-150, -100, 40)
  const area = Float64Array.of(1, 0.8, 1)
  balanceMixedLayerHeat(heat, area, Float64Array.of(1, 1, cover))
  expect(heat.every(value => Number.isFinite(value) && Math.abs(value) < 151)).toBe(true)
  expect(heat[0]).toBeLessThanOrEqual(0)
  expect(heat[1]).toBeLessThanOrEqual(0)
  expect(heat[2]).toBeGreaterThanOrEqual(0)
  expect(heat.reduce((sum, value, i) => sum + value * area[i], 0)).toBeCloseTo(0, 9)
})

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
