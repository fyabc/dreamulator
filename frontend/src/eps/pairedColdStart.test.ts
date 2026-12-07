import { expect, it } from 'vitest'
import { createT21DryCore } from './dryCore'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { createPairedColdStart } from './pairedColdStart'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'

const config = { ...HELD_SUAREZ_CONFIG, referencePressurePa: 101_325 }

it('keeps a flat start dry and motionless at the configured pressure', () => {
  const core = createT21DryCore(config)
  const { dry, moisture } = createPairedColdStart(core, config)
  const state = core.readGrid(dry)
  expect(state.surfacePressurePa.every(value => value === config.referencePressurePa)).toBe(true)
  expect(state.layers[0].temperatureK[2]).toBeCloseTo(210, 10)
  expect(state.layers[state.layers.length - 1].temperatureK[0]).toBeCloseTo(285.2037, 3)
  expect(state.layers.every(layer => !layer.windMPerS.east.some(Boolean) && !layer.windMPerS.north.some(Boolean))).toBe(true)
  expect(moisture.mixingRatioKgPerKg.every(value => value === 0)).toBe(true)
})

it('sets the uniform pressure mode from the Gaussian mean elevation and initializes every tracer mass from it', () => {
  const core = createT21DryCore(config)
  const { grid, areaMean } = core.transform
  const surfaceGeopotential = Float64Array.from({ length: grid.points }, (_, point) => point < grid.longitudesRad.length ? 50_000 : 1400)
  const expectedPressurePa = config.referencePressurePa * Math.exp(-areaMean(surfaceGeopotential) / (config.gasConstantJPerKgK * config.referenceTemperatureK))
  const { dry, moisture } = createPairedColdStart(core, config, surfaceGeopotential)
  expect(dry.surfacePressureAnomalyPa.real.subarray(1).some(Boolean)).toBe(false)
  expect(core.readGrid(dry).surfacePressurePa[0]).toBeCloseTo(expectedPressurePa, 10)
  expect(moisture.dryAirMassKgPerM2[0]).toBeCloseTo(expectedPressurePa / config.gravityMPerS2 / SIGMA_LAYER_COUNT, 10)
  expect(createPairedColdStart(core, config, new Float64Array(grid.points))).toEqual(createPairedColdStart(core, config))
})
