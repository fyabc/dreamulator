import { expect, it } from 'vitest'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform } from './spectralTransform'
import { createStockSeaLevelPressure } from './stockSeaLevelPressure'

it('keeps flat surface pressure in hPa and applies the lapse correction over high ground', () => {
  const config = HELD_SUAREZ_CONFIG
  const transform = createT21SpectralTransform(config.radiusM)
  const heightM = 1_500
  const terrain = new Float64Array(transform.grid.points)
  terrain[1] = heightM * config.gravityMPerS2
  const surfacePa = 88_000
  const temperatureK = 285
  const logPressure = transform.analyze(terrain.map(() => Math.log(surfacePa / config.referencePressurePa)))
  const temperature = transform.analyze(terrain.map(() => temperatureK - config.referenceTemperatureK))
  const pressure = createStockSeaLevelPressure(config, transform, terrain)(logPressure, temperature)

  const lapse = 0.0065
  const gas = config.gasConstantJPerKgK
  const gravity = config.gravityMPerS2
  const sigma = SIGMA_CENTERS[SIGMA_LAYER_COUNT - 1]
  const surfaceK = temperatureK * (1 + gas * lapse / gravity * (1 / sigma - 1))
  const exactHpa = surfacePa / 100 * (1 + lapse * heightM / surfaceK) ** (gravity / (gas * lapse))
  expect(pressure[0]).toBeCloseTo(880, 9)
  expect(pressure[1]).toBeGreaterThan(pressure[0])
  expect(Math.abs(pressure[1] - exactHpa)).toBeLessThan(0.002)
})
