import { describe, expect, it } from 'vitest'
import { estimateEpsInitialTemperatureK } from './epsQuickTemperature'
import type { EpsMapEnvironment } from './mapSurface'
import { createT21SpectralTables } from './spectralTransform'

const earth: EpsMapEnvironment = {
  radiusM: 6_371_000, gravityMPerS2: 9.81, stellarTemperatureK: 5772,
  forcing: { rotationPeriodDays: 1, orbitalPeriodDays: 365.25, stellarFluxWPerM2: 1361,
    obliquityDeg: 23.44, eccentricity: 0.0167, seaLevelPressurePa: 101325,
    co2MoleFraction: 362e-6, periapsisSolarLongitudeDeg: 0, epochMeanAnomalyDeg: 0 },
}
const grid = createT21SpectralTables(earth.radiusM).grid
const mask = Uint8Array.from({ length: grid.points }, (_, i) => Number(i % 4 === 0))
const height = Float64Array.from(mask, value => value * 500)

describe('EPS initial temperature from the fast temperature stage', () => {
  it('gives a reproducible global seed that responds to stellar flux and CO₂', () => {
    const estimate = (forcing = earth.forcing) => estimateEpsInitialTemperatureK({ ...earth, forcing }, grid, mask, height)
    const reference = estimate()
    expect(reference).toBeGreaterThan(245)
    expect(reference).toBeLessThan(310)
    expect(estimate()).toBe(reference)
    expect(estimate({ ...earth.forcing, stellarFluxWPerM2: 1420 })).toBeGreaterThan(reference)
    expect(estimate({ ...earth.forcing, co2MoleFraction: 724e-6 })).toBeGreaterThan(reference)
  })
})
