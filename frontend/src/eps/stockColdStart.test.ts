import { expect, it } from 'vitest'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { createT21SpectralTransform } from './spectralTransform'
import { createStockRestAtmosphere } from './stockColdStart'

it('matches the T21 rest temperature spectrum and pressure at the native Earth model entry', () => {
  const gravityMPerS2 = 9.80665
  const temperatureScaleK = 752.0451594221566
  const velocityScaleMPerS = 464.5825661323926
  const averageGeopotential = 0.014936212099710019 * velocityScaleMPerS ** 2 / Math.SQRT2
  const transform = createT21SpectralTransform(HELD_SUAREZ_CONFIG.radiusM)
  const cold = createStockRestAtmosphere({ ...HELD_SUAREZ_CONFIG, gravityMPerS2, referencePressurePa: 101_325 },
    new Float64Array(transform.grid.points).fill(averageGeopotential))
  expect(cold.parameters.referencePressurePa).toBeCloseTo(98_568.75003714746, 8)
  expect(cold.parameters.referenceTemperatureK).toBe(250)
  expect(cold.seaLevelPressurePa).toBe(101_325)
  const nativePackedMeans = [-0.07507979049969625, -0.0744806976031863, -0.05348077197411185, -0.02632044816611121,
    -0.004680955107600654, 0.013387717413704885, 0.0289752684625041, 0.04273220704059372, 0.05507815605262496, 0.06629943552411213]
  cold.atmosphere.dry.current.layers.forEach((layer, level) => {
    expect(layer.temperatureAnomalyK.real[0]).toBeCloseTo(nativePackedMeans[level] * temperatureScaleK * Math.sqrt(2 * Math.PI), 10)
    expect(layer.temperatureAnomalyK.real.slice(1).every(value => value === 0)).toBe(true)
    expect(layer.divergence.real.every(value => value === 0)).toBe(true)
    expect(layer.vorticity.real.every(value => value === 0)).toBe(true)
  })
  expect(cold.atmosphere.dry.current.logSurfacePressureRatio.real.every(value => value === 0)).toBe(true)
  expect(cold.atmosphere.vapor.current.every(layer => layer.real.every(value => value === 0))).toBe(true)
  expect(cold.atmosphere.dry.previousFiltered).toEqual(cold.atmosphere.dry.current)
})
