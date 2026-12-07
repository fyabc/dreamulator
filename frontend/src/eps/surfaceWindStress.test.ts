import { expect, it } from 'vitest'
import { createT21DryCore } from './dryCore'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { exchangeSurfaceMoisture, saturationMixingRatioKgPerKg } from './moistColumn'
import { t21ModeIndex } from './spectralTransform'
import { exchangeSurfaceSensibleHeat } from './surfaceSensibleHeat'
import { applySurfaceWindStress, seaMomentumExchange, seaScalarTransfer } from './surfaceWindStress'

it('uses the neutral log law and changes drag with buoyancy and previous stress', () => {
  const constants = HELD_SUAREZ_CONFIG
  const surface = { surfacePressurePa: 100_000, seaSurfaceTemperatureK: 290, windSpeedMPerS: 10 }
  const ratio = 0.95
  const layer = { pressurePa: surface.surfacePressurePa * ratio, temperatureK: 290 * ratio ** (287 / 1004),
    mixingRatioKgPerKg: saturationMixingRatioKgPerKg(290, surface.surfacePressurePa), dryAirMassKgPerM2: 1000 }
  const neutral = seaMomentumExchange(layer, surface, 0, constants)
  const heightM = 287 * layer.temperatureK * (1 + (461.5 / 287 - 1) * layer.mixingRatioKgPerKg / (1 + layer.mixingRatioKgPerKg))
    * Math.log(1 / ratio) / 9.80665
  expect(neutral.richardson).toBeCloseTo(0, 12)
  expect(neutral.coefficient).toBeCloseTo((0.4 / Math.log(heightM / 1.5e-5)) ** 2, 13)
  expect(seaMomentumExchange({ ...layer, temperatureK: layer.temperatureK + 3 }, surface, 0, constants).coefficient)
    .toBeLessThan(neutral.coefficient)
  expect(seaMomentumExchange({ ...layer, temperatureK: layer.temperatureK - 3 }, surface, 0, constants).coefficient)
    .toBeGreaterThan(neutral.coefficient)
  const rough = seaMomentumExchange(layer, surface, 0.3, constants)
  expect(rough.roughnessM).toBeGreaterThan(neutral.roughnessM)
  expect(rough.coefficient).toBeGreaterThan(neutral.coefficient)
  expect(() => seaMomentumExchange(layer, surface, -0.1, constants)).toThrow(RangeError)
})

it('suppresses calm stable exchange but retains free convection over warmer open water', () => {
  const constants = HELD_SUAREZ_CONFIG
  const layer = { pressurePa: 95_000, temperatureK: 285, mixingRatioKgPerKg: 0, dryAirMassKgPerM2: 1000 }
  const stable = { surfacePressurePa: 100_000, seaSurfaceTemperatureK: 275, windSpeedMPerS: 0 }
  const unstable = { ...stable, seaSurfaceTemperatureK: 298 }
  const cold = seaScalarTransfer(layer, stable, 0, constants)
  const warm = seaScalarTransfer(layer, unstable, 0, constants)
  expect(warm.potentialTemperatureFactor).toBeCloseTo((100 / 95) ** (287 / 1004), 14)
  expect(cold.massConductanceKgPerM2PerS).toBeGreaterThan(0)
  expect(cold.massConductanceKgPerM2PerS).toBeLessThan(warm.massConductanceKgPerM2PerS * 1e-4)
  expect(warm).toEqual(seaScalarTransfer(layer, { ...unstable, windSpeedMPerS: 1 }, 0, constants))
  const evaporation = exchangeSurfaceMoisture(layer, unstable, 900, 287, undefined, warm)
  expect(evaporation.netWaterToAtmosphereKgPerM2).toBeGreaterThan(0)
  expect(evaporation.netWaterToAtmosphereKgPerM2).toBe(layer.dryAirMassKgPerM2 * evaporation.layer.mixingRatioKgPerKg)
  const saturated = { ...layer, mixingRatioKgPerKg: warm.surfaceSpecificHumidity / (1 - warm.surfaceSpecificHumidity) }
  expect(exchangeSurfaceMoisture(saturated, unstable, 900, 287, undefined, warm).netWaterToAtmosphereKgPerM2).toBe(0)
  const intermediate = { ...stable, seaSurfaceTemperatureK: 287 }
  const transfer = seaScalarTransfer(layer, intermediate, 0, constants)
  const heat = exchangeSurfaceSensibleHeat(layer, intermediate, 900, 287, 1004, transfer)
  expect(heat.heatToAtmosphereJPerM2).toBeLessThan(0)
  expect(heat.heatToAtmosphereJPerM2).toBe(1004 * layer.dryAirMassKgPerM2 * heat.warmingK)
})

it('returns the implicit analytic wind and nonnegative work on a uniform layer', () => {
  const core = createT21DryCore(HELD_SUAREZ_CONFIG)
  const { transform } = core
  const { grid, windFromVorticityDivergence } = transform
  const layer = core.restState().layers[0]
  layer.vorticity.real[t21ModeIndex(1, 0)] = 1e-5
  layer.divergence.imaginary[t21ModeIndex(5, 2)] = 6e-6
  const wind = windFromVorticityDivergence(layer.vorticity, layer.divergence)
  const mass = new Float64Array(grid.points).fill(1000)
  const exchange = new Float64Array(grid.points).fill(0.04)
  const stepS = 900
  const filtered = applySurfaceWindStress(transform, layer, wind, mass, exchange, stepS)
  const next = windFromVorticityDivergence(filtered.layer.vorticity, filtered.layer.divergence)
  for (const component of ['east', 'north'] as const) {
    const exact = wind[component].map(value => value / (1 + 0.04 * stepS / 1000))
    expect(Math.max(...next[component].map((value, point) => Math.abs(value - exact[point])))).toBeLessThan(1e-12)
  }
  expect(filtered.budget.iterations).toBe(1)
  expect(filtered.budget.kineticLossJPerM2).toBeCloseTo(filtered.budget.workHeatJPerM2, 8)
  expect(filtered.budget.physicalHeatJPerM2).toBeGreaterThan(filtered.budget.timeDiscretizationHeatJPerM2)
  const stationary = core.restState().layers[0]
  const calm = windFromVorticityDivergence(stationary.vorticity, stationary.divergence)
  const quiet = applySurfaceWindStress(transform, stationary, calm, mass, exchange, stepS)
  expect(quiet.layer).toEqual(stationary)
  expect(quiet.budget.kineticLossJPerM2).toBe(0)
  expect(quiet.budget.maximumStressPa).toBe(0)
})

it('satisfies the projected momentum equation and the kinetic work identity for nonuniform masses', () => {
  const core = createT21DryCore(HELD_SUAREZ_CONFIG)
  const { transform } = core
  const { grid, windFromVorticityDivergence, analyzeVector, areaMean } = transform
  const layer = core.restState().layers[0]
  layer.vorticity.real[t21ModeIndex(16, 12)] = 2e-5
  layer.divergence.imaginary[t21ModeIndex(21, 3)] = 1e-5
  const wind = windFromVorticityDivergence(layer.vorticity, layer.divergence)
  const mass = Float64Array.from(grid.latitudeSines.flatMap(sine => grid.longitudesRad.map(longitude =>
    1000 * (1 + 0.62 * (1 - sine ** 2) * Math.cos(3 * longitude)))))
  const exchange = mass.map((value, point) => (value / 1000) * (0.04 + 0.01 * Math.sin(point)))
  const stepS = 900
  const update = applySurfaceWindStress(transform, layer, wind, mass, exchange, stepS)
  const next = windFromVorticityDivergence(update.layer.vorticity, update.layer.divergence)
  const projectedResidual = analyzeVector({
    east: next.east.map((value, point) => mass[point] * (value - wind.east[point]) + stepS * exchange[point] * value),
    north: next.north.map((value, point) => mass[point] * (value - wind.north[point]) + stepS * exchange[point] * value),
  })
  const reconstructedResidual = windFromVorticityDivergence(projectedResidual.vorticity, projectedResidual.divergence)
  for (const component of ['east', 'north'] as const) {
    expect(Math.max(...reconstructedResidual[component].map(Math.abs))).toBeLessThan(5e-9)
  }
  /** Integrate the horizontal kinetic energy with the fixture's mass and area weights. */
  const kinetic = (field: typeof wind) => areaMean(field.east.map((east, point) => mass[point] * (east ** 2 + field.north[point] ** 2) / 2))
  expect(kinetic(wind) - kinetic(next)).toBeCloseTo(update.budget.workHeatJPerM2, 8)
  expect(update.budget.workHeatJPerM2).toBeGreaterThan(0)
  expect(update.budget.iterations).toBeGreaterThan(1)
})
