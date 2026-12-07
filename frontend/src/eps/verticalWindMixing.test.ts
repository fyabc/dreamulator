import { expect, it } from 'vitest'
import { createT21DryCore } from './dryCore'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { t21ModeIndex } from './spectralTransform'
import { applyVerticalWindMixing } from './verticalWindMixing'

it.each([false, true])('mixes projected wind conservatively with nonuniform pressure and exchange: %s', nonuniform => {
  const { transform, restState } = createT21DryCore(HELD_SUAREZ_CONFIG)
  const { grid, analyzeVector, windFromVorticityDivergence, areaMean } = transform
  const layers = restState().layers.slice(0, 2)
  layers[0].vorticity.real[t21ModeIndex(1, 0)] = 1e-5
  layers[0].divergence.imaginary[t21ModeIndex(7, 3)] = 6e-6
  layers[1].vorticity.real[t21ModeIndex(18, 8)] = 2e-5
  const winds = layers.map(layer => windFromVorticityDivergence(layer.vorticity, layer.divergence))
  const mass = Float64Array.from({ length: grid.points }, (_, point) => nonuniform ? 1000 * (1 + 0.2 * Math.sin(point)) : 1000)
  const masses = new Float64Array(2 * grid.points)
  masses.set(mass)
  masses.set(mass, grid.points)
  const exchange = mass.map((air, point) => air * (nonuniform ? 0.25 * (1 + Math.cos(12 * grid.longitudesRad[point % 64])) : 0.25))
  const targets = winds.map((wind, index) => {
    const other = winds[1 - index]
    /** Evaluate the two-layer implicit wind exchange used as the reference. */
    const moved = (own: Float64Array, adjacent: Float64Array) => own.map((value, point) =>
      value + exchange[point] * (adjacent[point] - value) / (mass[point] + 2 * exchange[point]))
    return { wind: { east: moved(wind.east, other.east), north: moved(wind.north, other.north) }, heatJPerM2: new Float64Array(grid.points) }
  })
  /** Compute squared horizontal speed at a selected grid point. */
  const speedSquared = (wind: typeof winds[number], point: number) => wind.east[point] ** 2 + wind.north[point] ** 2
  targets[0].heatJPerM2.set(mass.map((air, point) => 0.5 * air * (speedSquared(winds[0], point) + speedSquared(winds[1], point)
    - speedSquared(targets[0].wind, point) - speedSquared(targets[1].wind, point))))

  const { updated, budget } = applyVerticalWindMixing(transform, layers, winds, masses, targets)
  for (const [index, { wind, layer }] of updated.entries()) {
    expect(layer.temperatureAnomalyK).toBe(layers[index].temperatureAnomalyK)
    const target = targets[index].wind
    const projectedResidual = analyzeVector({ east: wind.east.map((value, point) => mass[point] * (value - target.east[point])),
      north: wind.north.map((value, point) => mass[point] * (value - target.north[point])) })
    const residual = windFromVorticityDivergence(projectedResidual.vorticity, projectedResidual.divergence)
    for (const component of ['east', 'north'] as const) {
      expect(Math.max(...residual[component].map(Math.abs))).toBeLessThan(2e-7)
      expect(Math.max(...wind[component].map((value, point) => Math.abs(value + updated[1 - index].wind[component][point]
        - winds[index][component][point] - winds[1 - index][component][point])))).toBeLessThan(2e-9)
    }
  }
  const heat = updated.reduce((sum, entry) => sum + areaMean(entry.heatJPerM2), 0)
  expect(Math.abs(heat - budget.kineticLossJPerM2) / heat).toBeLessThan(1e-11)
  expect(budget.angularMomentumChangePerRadiusKgPerMS / budget.momentumTransferScaleKgPerMS).toBeLessThan(1e-12)
  if (nonuniform) expect(budget.projectionHeatJPerM2).toBeGreaterThan(1)
  else expect(budget.projectionHeatJPerM2).toBeLessThan(1e-20)
})
