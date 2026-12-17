import { expect, test } from 'vitest'
import { LATENT_HEAT_J_PER_KG } from '../eps/moistColumn.ts'
import { rotationLandEvaporationDemand, solveRotationLandWaterCycle, steadyRotationLandWater } from './rotationLandWater.ts'

test('land evaporation requires thawed soil and a vapour deficit', () => {
  expect(rotationLandEvaporationDemand(270, 100_000, 0).fluxWm2).toBe(0)
  expect(rotationLandEvaporationDemand(295, 100_000, 0.04).fluxWm2).toBe(0)
  expect(rotationLandEvaporationDemand(295, 100_000, 0.01).fluxWm2).toBeGreaterThan(0)
  const temperature = 274
  const low = rotationLandEvaporationDemand(temperature, 100_000, 0)
  const high = rotationLandEvaporationDemand(temperature + 1e-5, 100_000, 0)
  expect((high.fluxWm2 - low.fluxWm2) / 1e-5).toBeCloseTo(low.slopeWm2K, 3)
})

test('steady soil uses rainfall for evaporation first and drains the excess', () => {
  expect(steadyRotationLandWater(80, 20)).toEqual({ evaporationWm2: 20, runoffWm2: 0, waterKgM2: 50 })
  expect(steadyRotationLandWater(20, 80)).toEqual({ evaporationWm2: 20, runoffWm2: 60, waterKgM2: 500 })
  expect(steadyRotationLandWater(0, 0)).toEqual({ evaporationWm2: 0, runoffWm2: 0, waterKgM2: 0 })
})

test('periodic soil carries water into dry phases and balances each phase including the wrap', () => {
  const stepS = 864_000
  const rain = Float64Array.of(0, 0, 3500, 0)
  const demand = Float64Array.of(180, 250, 0, 100)
  const result = solveRotationLandWaterCycle(demand, rain, stepS)
  expect(result.evaporationWm2[0]).toBeGreaterThan(0)
  expect(result.runoffWm2[2]).toBeGreaterThan(0)
  for (let j = 0; j < rain.length; j++) {
    const previous = (j + rain.length - 1) % rain.length
    const storage = LATENT_HEAT_J_PER_KG * (result.waterKgM2[j] - result.waterKgM2[previous]) / stepS
    expect(rain[j] - result.evaporationWm2[j] - result.runoffWm2[j] - storage).toBeCloseTo(0, 6)
  }
})

test('a precipitation-free cycle never creates a lasting water source', () => {
  const dry = solveRotationLandWaterCycle(Float64Array.of(0, 160, 220), new Float64Array(3), 864_000)
  expect(dry.evaporationWm2.reduce((total, value) => total + value, 0)).toBeCloseTo(0, 6)
})
