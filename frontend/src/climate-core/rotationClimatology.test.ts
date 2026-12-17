import { expect, test } from 'vitest'
import { diagnoseDaylightCirculation, orbitalMonthWeights } from './rotationClimatology.ts'

test('orbital months integrate the solar phases in elapsed time and retain resonances', () => {
  const commensurate = orbitalMonthWeights(4, 4, 12, 0)
  expect(commensurate.map(weights => Array.from(weights))).toEqual(
    Array.from({ length: 12 }, (_, month) => Array.from({ length: 4 }, (_, phase) =>
      phase === month % 4 ? expect.closeTo(1) : 0)),
  )
  const drifting = orbitalMonthWeights(4, 4, 17.3, -.9)
  for (const weights of drifting) {
    expect(weights.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12)
    expect(weights.every(value => value > .2 && value < .3)).toBe(true)
  }
})

test('daylight wind points toward the thermal low with zero Coriolis and keeps the reference mass', () => {
  const columns = 8
  const air = Float64Array.from({ length: columns * 4 }, (_, i) => 10 + 25 * Math.cos(2 * Math.PI * (i % columns) / columns))
  const land = new Float64Array(air.length)
  const { pressureHpa, east, north } = diagnoseDaylightCirculation(air, land, columns, 6.37e6, 0, 101325, 9.81)
  expect(pressureHpa[0]).toBeLessThan(pressureHpa[4])
  expect(pressureHpa.reduce((sum, value) => sum + value, 0) / pressureHpa.length).toBeCloseTo(1013.25, 9)
  expect(east[1]).toBeLessThan(0)
  expect(north[1]).toBeCloseTo(0)
  expect(east.every(Number.isFinite)).toBe(true)
})
