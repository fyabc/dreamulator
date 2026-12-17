import { expect, test } from 'vitest'
import { harmonicWindow, resolveInsolationModes, solveHarmonicThermalResponse } from './harmonicInsolation.ts'
import { stellarShortwaveOptics } from './orogenOceanAlbedo.ts'
import type { RotationLinearHeat } from './rotationPeriodicHeat.ts'

const turn = 2 * Math.PI
const year = 365.25 * 86400
const annualRate = turn / year

test('retains orbital and rotational mixing terms and folds synchronous terms at zero frequency', () => {
  const sample = (orbitS: number, spinS: number) => ({
    incomingShortwaveWPerM2: Float64Array.of(9 + 5 * Math.cos(annualRate * orbitS)
      + 3 * Math.cos(annualRate * (spinS - orbitS))),
  })
  const orbit = { fluxAtSemimajorAxisWPerM2: 1361, orbitalPeriodS: year, rotationRadPerS: annualRate,
    eccentricity: .2, obliquityRad: 0, periapsisSolarLongitudeRad: 0, epochMeanAnomalyRad: 0,
    epochPrimeMeridianRightAscensionRad: 0 }
  const modes = resolveInsolationModes(orbit, 1, sample)
  const stationary = modes.filter(mode => mode.frequencyRadPerS === 0)
  expect(stationary.reduce((sum, mode) => sum + mode.realWm2[0], 0)).toBeCloseTo(12, 10)
  expect(harmonicWindow(0, 123, year).real).toBe(1)
  expect(harmonicWindow(annualRate, 0, year).real).toBeCloseTo(0, 12)
})

test('the same energy balance handles the steady and oscillating terms', () => {
  const n = Float64Array.of(0)
  const one = Float64Array.of(1)
  const heat: RotationLinearHeat = {
    area: one, surfaceCapacityJm2K: one, airCapacityJm2K: one,
    surfaceLossWm2K: one, airLossWm2K: one, airToSurfaceWm2K: n, surfaceToAirWm2K: n, airRedistributionWm2K: n,
  }
  const response = solveHarmonicThermalResponse([
    { frequencyRadPerS: 0, realWm2: Float64Array.of(4), imagWm2: n },
    { frequencyRadPerS: 1, realWm2: Float64Array.of(2), imagWm2: n },
  ], heat, one, n)
  expect(response(0, 0).surfaceK[0]).toBeCloseTo(5, 10)
  expect(response(0, turn).surfaceK[0]).toBeCloseTo(4, 10)
})

test('visible and scattered shortwave vary continuously with stellar temperature', () => {
  expect(stellarShortwaveOptics(5772)).toEqual({ visibleIrradianceFraction: .5, rayleighSpectralScale: 1 })
  const red = stellarShortwaveOptics(4365)
  const blue = stellarShortwaveOptics(6500)
  expect(red.visibleIrradianceFraction).toBeLessThan(.5)
  expect(red.rayleighSpectralScale).toBeLessThan(1)
  expect(blue.visibleIrradianceFraction).toBeGreaterThan(.5)
  expect(blue.rayleighSpectralScale).toBeGreaterThan(1)
})
