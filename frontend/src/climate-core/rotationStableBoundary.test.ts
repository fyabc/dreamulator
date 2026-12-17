import { expect, test } from 'vitest'
import { createRotationStableBoundary } from './rotationStableBoundary.ts'

const exchange = createRotationStableBoundary(101325, 9.80665, 40 / 396)

test.each([[224, 250, 140, 0.9], [216, 254, 130, 5], [260, 252, 220, 5]])(
  'a stable layer conserves the column heat budget at %s K', (surface, column, down, sensible) => {
    const flux = exchange(surface, column, down, sensible, 0.83)
    expect(flux.airHeatChangeWm2 + flux.surfaceHeatChangeWm2 + flux.outgoingChangeWm2).toBeCloseTo(0, 7)
    expect(Number.isFinite(flux.boundaryAirK)).toBe(true)
  },
)

test('zero darkness weight preserves the baseline heat fluxes', () => {
  const flux = exchange(221, 249, 145, 0.9, 0)
  expect(Math.abs(flux.surfaceHeatChangeWm2) + Math.abs(flux.airHeatChangeWm2)
    + Math.abs(flux.outgoingChangeWm2)).toBe(0)
})
