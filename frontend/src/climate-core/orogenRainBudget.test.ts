import { expect, test } from 'vitest'
import { earthOrogenPlanet } from './orogenPlanet.ts'
import { rainMonthSeconds, solveRainBudget, type RainAnchor } from './orogenRainBudget.ts'
import { rainGeometry, stabilityField } from './orogenRainForcing.ts'

test('strong transport on a small planet preserves stability bounds and solves the upwind equation', () => {
  const rows = 60
  const columns = 120
  const grid = rainGeometry(rows, columns, { ...earthOrogenPlanet, radiusM: earthOrogenPlanet.radiusM / 4 })
  const zero = new Float64Array(rows * columns)
  // Only the first half of the southernmost row has excess pressure. With a
  // uniform north wind each column has an independent exact recurrence.
  const pressureHpa = zero.slice().fill(1000)
  pressureHpa.fill(1040, (rows - 1) * columns, (rows - .5) * columns)
  const speed = 20
  const field = stabilityField(grid, {
    pressureHpa, airC: zero, seaLevelC: zero, ice: zero, eastMs: zero, northMs: zero.slice().fill(speed),
  }, zero, { itczDeg: 0, northHighDeg: 90, southHighDeg: -90 })
  const transport = speed * 86400 / grid.dyM
  let squaredResidual = 0
  for (let i = 0; i < field.length; i++) {
    const south = i + columns < field.length ? field[i + columns] : field[i]
    const source = pressureHpa[i] > 1000 ? 10 : 0
    squaredResidual += (field[i] + transport * (field[i] - south) - source) ** 2
  }
  expect(Math.sqrt(squaredResidual)).toBeLessThanOrEqual(1e-3 * 10 * Math.sqrt(columns / 2))
  expect(Math.min(...field)).toBeGreaterThanOrEqual(-1e-10)
  expect(Math.max(...field)).toBeLessThanOrEqual(10 + 1e-10)
})

function uniformBudget(evaporationMmDay: number, saturationKgM2 = .1, rows = 6, soilEvaporationMmDay = 0) {
  const columns = rows * 2
  const grid = rainGeometry(rows, columns, earthOrogenPlanet)
  const field = (value = 0) => new Float64Array(rows * columns).fill(value)
  const anchor: RainAnchor = {
    rotationalEastMs: field(), rotationalNorthMs: field(), divergentEastMs: field(), divergentNorthMs: field(),
    rowDiffusivity: new Float64Array(rows), rowMeridionalDiffusivity: new Float64Array(rows),
    rate: field(1), liftPerS: field(), saturationKgM2: field(saturationKgM2),
    oceanEvaporation: field(evaporationMmDay / 86400), potentialLandEvaporation: field(soilEvaporationMmDay / 86400),
    snowShare: field(), airTemperatureC: field(), columnFraction: field(1),
    openFaces: { east: field(1), north: field(1) },
  }
  const land = field(soilEvaporationMmDay > 0 ? 1 : 0)
  return solveRainBudget([anchor], land, rows, columns, grid.area, 12 * rainMonthSeconds, earthOrogenPlanet.radiusM)
}

test.each([6, 12])('weak but nonzero evaporation closes at %i rows', rows => {
  const { second, convergence } = uniformBudget(.0008, .1, rows)
  expect(convergence.map(pass => pass[0].status)).toEqual(['converged', 'converged'])
  expect(Math.abs(second[0].balance - 1)).toBeLessThan(.02)
  expect(second[0].water[0]).toBeGreaterThan(0)
})

test('an empty column cannot recycle its initial guess into precipitation', () => {
  const { second, convergence } = uniformBudget(0)
  expect(convergence.map(pass => pass[0].status)).toEqual(['dry', 'dry'])
  expect(second[0].balance).toBe(1)
  expect(second[0].rain.every(value => value === 0)).toBe(true)
  expect(second[0].water.every(value => value === 0)).toBe(true)
})

test('an empty first pass can receive independently stored soil water in the second pass', () => {
  const { second, convergence } = uniformBudget(0, .1, 6, .01)
  expect(convergence.map(pass => pass[0].status)).toEqual(['dry', 'converged'])
  expect(second[0].evaporation[0]).toBeGreaterThan(0)
  expect(Math.abs(second[0].balance - 1)).toBeLessThan(.02)
})

test('a stationary column with unresolved flux is reported as stalled', () => {
  const { second } = uniformBudget(.0001, 100)
  expect(second[0].status).toBe('stalled')
  expect(second[0].changeMm).toBe(0)
  expect(second[0].imbalanceMmDay).toBeGreaterThan(.0001)
})
