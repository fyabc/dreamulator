import { expect, test } from 'vitest'
import { createRotationHeatAcceleration } from './rotationHeatAcceleration.ts'
import { solveRotationLinearHeatCycle, thermalMidpointWeight, type RotationLinearHeat } from './rotationPeriodicHeat.ts'

test('uses the midpoint of the exact linear thermal relaxation between two endpoints', () => {
  const seconds = 40
  const capacity = 100
  const loss = 5
  const start = 270
  const equilibrium = 300
  const stateAt = (time: number) => equilibrium + (start - equilibrium) * Math.exp(-loss * time / capacity)
  const midpoint = start + thermalMidpointWeight(seconds, capacity, loss) * (stateAt(seconds) - start)
  expect(midpoint).toBeCloseTo(stateAt(seconds / 2), 12)
  expect(thermalMidpointWeight(0, capacity, loss)).toBe(.5)
  expect(thermalMidpointWeight(1e8, capacity, loss)).toBe(1)
})

test('direct thermal cycle preserves the mean, harmonic gain, and lag', () => {
  const scalar = (value: number) => Float64Array.of(value)
  const model: RotationLinearHeat = {
    area: scalar(1), surfaceCapacityJm2K: scalar(2), airCapacityJm2K: scalar(4),
    surfaceLossWm2K: scalar(3), airLossWm2K: scalar(5), airToSurfaceWm2K: scalar(0),
    surfaceToAirWm2K: scalar(0), airRedistributionWm2K: scalar(0),
  }
  const period = 2 * Math.PI
  const phase = Array.from({ length: 12 }, (_, j) => period * j / 12)
  const result = solveRotationLinearHeatCycle(model, {
    surface: phase.map(angle => scalar(6 + 13 * Math.cos(angle))),
    air: phase.map(() => scalar(0)),
  }, period)
  for (const [j, angle] of phase.entries()) {
    expect(result.temperature.surface[j][0]).toBeCloseTo(2 + 3 * Math.cos(angle) + 2 * Math.sin(angle), 11)
    expect(result.tendency.surface[j][0]).toBeCloseTo(-3 * Math.sin(angle) + 2 * Math.cos(angle), 11)
  }
})

test('direct backward Euler mode handles a pure Nyquist forcing across the cycle boundary', () => {
  const scalar = (value: number) => Float64Array.of(value)
  const model: RotationLinearHeat = {
    area: scalar(1), surfaceCapacityJm2K: scalar(1), airCapacityJm2K: scalar(2),
    surfaceLossWm2K: scalar(1), airLossWm2K: scalar(1), airToSurfaceWm2K: scalar(0),
    surfaceToAirWm2K: scalar(0), airRedistributionWm2K: scalar(0),
  }
  const result = solveRotationLinearHeatCycle(model,
    { surface: [3, -3, 3, -3].map(value => scalar(value)), air: [0, 0, 0, 0].map(value => scalar(value)) }, 4,
    'backward-euler')
  for (const [j, field] of result.temperature.surface.entries()) {
    expect(field[0]).toBeCloseTo(j % 2 === 0 ? 1 : -1, 11)
  }
})

test('the history predictor accelerates a heat correction with a known fixed point', () => {
  const scalar = (value: number) => Float64Array.of(value)
  const model: RotationLinearHeat = {
    area: scalar(1), surfaceCapacityJm2K: scalar(1), airCapacityJm2K: scalar(2),
    surfaceLossWm2K: scalar(2), airLossWm2K: scalar(3), airToSurfaceWm2K: scalar(0),
    surfaceToAirWm2K: scalar(0), airRedistributionWm2K: scalar(0),
  }
  const state = { surface: [scalar(0)], air: [scalar(0)] }
  const forcing = { surface: [scalar(0)], air: [scalar(0)] }
  const predictor = createRotationHeatAcceleration(model, 1)
  for (let step = 0; step < 6; step++) {
    const previous = predictor.capture(forcing, state)
    forcing.surface[0][0] += .2 * (10 - forcing.surface[0][0])
    state.air[0][0] += .2 * (5 - state.air[0][0])
    predictor.apply(previous, forcing, state)
  }
  expect(forcing.surface[0][0]).toBeCloseTo(10, 5)
  expect(state.air[0][0]).toBeCloseTo(5, 5)
})
