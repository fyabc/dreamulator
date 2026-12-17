import { expect, test } from 'vitest'
import { LATENT_HEAT_J_PER_KG } from '../eps/moistColumn.ts'
import { createRotationWaterColumn } from './rotationWaterColumn.ts'
import { solveSphericalHeat } from './sphericalHeat.ts'

const rows = 4
const columns = 8
const points = rows * columns
const area = Float64Array.from({ length: points }, (_, i) => {
  const row = Math.floor(i / columns)
  return (Math.cos(Math.PI * row / rows) - Math.cos(Math.PI * (row + 1) / rows)) / (2 * columns)
})
const temperature = new Float64Array(points).fill(289)
const solve = createRotationWaterColumn(rows, columns, 101325, 3e-7, area)

test('a dry column cannot condense without a water source', () => {
  const water = solve(new Float64Array(points), temperature)
  expect(water.columnWaterKgM2.every(value => value === 0)).toBe(true)
  expect(water.condensationWm2.every(value => value === 0)).toBe(true)
})

test('diffusion moves some evaporation to condense away from the source', () => {
  const evaporation = new Float64Array(points)
  evaporation[12] = 120
  const water = solve(evaporation, temperature)
  expect(water.condensationWm2[12]).toBeLessThan(evaporation[12])
  expect(water.condensationWm2[13]).toBeGreaterThan(0)
  expect(water.columnWaterKgM2.every(value => value >= 0)).toBe(true)
  expect(Math.abs(water.residualWm2)).toBeLessThan(1e-4)
})

test('the transient budget accounts for the water kept in the atmosphere', () => {
  const previous = new Float64Array(points).fill(30)
  const evaporation = new Float64Array(points)
  const water = solve(evaporation, temperature, previous, 3600, previous)
  expect(water.columnWaterKgM2[12]).toBeLessThan(30)
  expect(water.condensationWm2[12]).toBeGreaterThan(0)
  expect(Math.abs(water.residualWm2)).toBeLessThan(1e-4)
})

test('solves marine evaporation and condensation using the same final vapour store', () => {
  const previous = new Float64Array(points).fill(5)
  const landEvaporation = new Float64Array(points).fill(3)
  const seconds = 86400
  const ocean = {
    dryWm2: new Float64Array(points).fill(90),
    saturatedWm2: new Float64Array(points).fill(8),
    sensitivityWm2PerKgM2: new Float64Array(points).fill(4),
  }
  const result = solve(landEvaporation, temperature, previous, seconds, undefined,
    new Float64Array(points).fill(15), undefined, ocean)
  const vapor = result.columnWaterKgM2[0]
  expect(vapor).toBeLessThan((90 - 8) / 4)
  expect(result.evaporationWm2[0]).toBeCloseTo(3 + 90 - 4 * vapor, 9)
  const storedWm2 = (vapor - previous[0]) * LATENT_HEAT_J_PER_KG / seconds
  expect(result.evaporationWm2[0] - result.condensationWm2[0]).toBeCloseTo(storedWm2, 4)
  expect(Math.abs(result.residualWm2)).toBeLessThan(1e-4)
})

test('preserves the saturated-air evaporation floor in a humid column', () => {
  const prescribed = new Float64Array(points).fill(3)
  const result = solve(prescribed, temperature, undefined, undefined, undefined,
    new Float64Array(points).fill(30), undefined, {
      dryWm2: new Float64Array(points).fill(60),
      saturatedWm2: new Float64Array(points).fill(18),
      sensitivityWm2PerKgM2: new Float64Array(points).fill(12),
    })
  expect(result.columnWaterKgM2[0]).toBeGreaterThan((60 - 18) / 12)
  expect(result.evaporationWm2[0]).toBe(21)
  expect(result.condensationWm2[0]).toBeCloseTo(21, 4)
})

test('uses the integrated saturation capacity when layers provide it', () => {
  const evaporation = new Float64Array(points).fill(75)
  const dry = solve(evaporation, temperature, undefined, undefined, undefined, new Float64Array(points).fill(10))
  const moist = solve(evaporation, temperature, undefined, undefined, undefined, new Float64Array(points).fill(30))
  expect(moist.columnWaterKgM2[0]).toBeGreaterThan(dry.columnWaterKgM2[0])
  expect(moist.condensationWm2[0]).toBeCloseTo(75, 4)
  expect(dry.condensationWm2[0]).toBeCloseTo(75, 4)
  expect(Math.abs(moist.residualWm2)).toBeLessThan(1e-4)
})

test('rising air condenses transported vapor and closes the steady water budget', () => {
  const evaporation = new Float64Array(points)
  evaporation[12] = 120
  const capacity = new Float64Array(points).fill(30)
  const unlifted = solve(evaporation, temperature, undefined, undefined, undefined, capacity)
  const frequencyPerS = new Float64Array(points)
  frequencyPerS[13] = 0.0001
  const lifted = solve(evaporation, temperature, undefined, undefined, undefined, capacity,
    { frequencyPerS, remainingVaporKgM2: new Float64Array(points) })
  expect(lifted.liftedCondensationWm2?.[13]).toBeGreaterThan(0)
  expect(lifted.condensationWm2[13]).toBeGreaterThan(unlifted.condensationWm2[13])
  expect(lifted.columnWaterKgM2[13]).toBeLessThan(unlifted.columnWaterKgM2[13])
  expect(Math.abs(lifted.residualWm2)).toBeLessThan(1e-4)
})

test('opposite flows on one shared latitude face conserve water across unequal cell areas', () => {
  const north = 4
  const south = north + columns
  const make = () => new Float64Array(points)
  const source = new Float64Array(points).fill(15)
  source[south] = 120
  const rhs = source.slice()
  const northForward = make()
  const northBackward = make()
  northForward[south] = area[south] / 2
  northBackward[south] = area[north] / 4
  solveSphericalHeat({ real: rhs, imag: make() }, rows, columns, make(), 1, 0, 0, 0, {
    conservative: true, faceTransport: { eastForward: make(), eastBackward: make(), northForward, northBackward, scale: 1 },
  })
  expect(rhs[north]).toBeGreaterThan(source[north])
  expect(rhs[south]).toBeLessThan(source[south])
  const imported = area[north] * (rhs[north] - source[north])
  const exported = area[south] * (source[south] - rhs[south])
  const netFlux = northForward[south] * rhs[south] - northBackward[south] * rhs[north]
  expect(imported).toBeCloseTo(netFlux, 6)
  expect(exported).toBeCloseTo(netFlux, 6)
})
