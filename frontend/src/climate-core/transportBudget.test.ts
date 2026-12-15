import { expect, it } from 'vitest'
import { solveSphericalHeat } from './sphericalHeat'

it.each([1, 0.25])('conserves a transported column across coastal faces with northward mixing scaled by %s', (meridionalScale) => {
  const rows = 12
  const columns = 24
  const size = rows * columns
  const zero = new Float64Array(size)
  const source = Float64Array.from({ length: size }, (_, point) => 30 + 6 * Math.sin(point))
  const initial = source.slice()
  const sink = 2
  const openFaces = {
    east: Float64Array.from({ length: size }, (_, point) => 0.25 + 0.75 * Math.abs(Math.sin(point))),
    north: Float64Array.from({ length: size }, (_, point) => 0.2 + 0.8 * Math.abs(Math.cos(point))),
  }
  const advection = {
    eastMs: Float64Array.from({ length: size }, (_, point) => 5 * Math.sin(point * 0.2)),
    northMs: Float64Array.from({ length: size }, (_, point) => 5 * Math.cos(point * 0.3)),
    velocityScale: 680_000,
  }
  const mixing = Float64Array.from({ length: rows }, (_, row) => 0.4 + row / rows)
  const meridional = mixing.map(value => value * meridionalScale)
  solveSphericalHeat({ real: source, imag: zero }, rows, columns, zero, sink, meridional, mixing, 0,
    { conservative: true, openFaces, advection })
  let budget = 0
  for (let point = 0; point < size; point++) {
    const row = Math.floor(point / columns)
    const area = (Math.cos(row * Math.PI / rows) - Math.cos((row + 1) * Math.PI / rows)) / (2 * columns)
    budget += area * (initial[point] - sink * source[point])
  }
  expect(Math.abs(budget)).toBeLessThan(2e-6)
})
