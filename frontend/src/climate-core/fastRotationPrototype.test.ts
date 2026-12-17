import { expect, test } from 'vitest'
import type { ClimateInput } from './climateInput.ts'
import { selectFastRotationMode, solveFastRotationPrototype } from './fastRotationPrototype.ts'
import { resolveFastClimateRoute } from './fastClimateRoute.ts'

const earth: ClimateInput = {
  version: 1, rotationPeriodS: 86166.72, orbitalPeriodS: 31557600, stellarFluxWPerM2: 1361,
  stellarTemperatureK: 5772, obliquityDeg: 23.44, eccentricity: .0167,
  radiusM: 6371220, gravityMPerS2: 9.80665, seaLevelPressurePa: 101325, co2MoleFraction: .000362,
  periapsisSolarLongitudeDeg: 282.9, epochMeanAnomalyDeg: 0, legacySubPlanetWarmingK: 0,
}
const locked = { ...earth, rotationPeriodS: earth.orbitalPeriodS, obliquityDeg: 0, eccentricity: 0 }

test('routes released fast climate from physics and checks the explicit daylight inputs', () => {
  const unaligned = { ...locked, substellarLongitudeAtEpochDeg: 10 }
  expect(resolveFastClimateRoute(earth)).toEqual({ mode: 'daily-mean' })
  expect(resolveFastClimateRoute({ ...earth, rotationPeriodS: 270743.04 })).toEqual({ mode: 'daily-with-daylight' })
  const moon = { ...earth, rotationPeriodS: 270743.04, orbitalPeriodS: 99.819592 * 86400, eccentricity: .0662,
    obliquityDeg: 19.94, stellarTemperatureK: 4365, co2MoleFraction: .000712 }
  expect(resolveFastClimateRoute(moon)).toEqual({ mode: 'daily-with-daylight' })
  expect(resolveFastClimateRoute(locked)).toEqual({ mode: 'fixed-star', warning: 'climate_fast_epoch_approximation' })
  expect(resolveFastClimateRoute(unaligned)).toEqual({ mode: 'fixed-star' })
  expect(resolveFastClimateRoute({ ...unaligned, obliquityDeg: 180, rotationPeriodS: 243 * 86400 }))
    .toEqual({ mode: 'moving-star' })
  expect(resolveFastClimateRoute({ ...unaligned, stellarTemperatureK: 4365 }))
    .toEqual({ mode: 'fixed-star' })
  for (const variant of [{ rotationPeriodS: 6.5 * 86400 }, { rotationPeriodS: earth.orbitalPeriodS * 1.0005 },
    { eccentricity: .1 }, { obliquityDeg: 170, rotationPeriodS: 86400 }]) {
    expect(resolveFastClimateRoute({ ...unaligned, ...variant }))
      .toEqual({ mode: 'daily-mean', warning: 'climate_fast_orbit_approximation' })
  }
  expect(resolveFastClimateRoute({ ...unaligned, seaLevelPressurePa: 200000 }))
    .toEqual({ mode: 'daily-mean', warning: 'climate_fast_radiation_approximation' })
})

test('routes the same physical input format to the four fast research regimes', () => {
  expect(selectFastRotationMode(earth)).toBe('daily-mean')
  expect(selectFastRotationMode({ ...earth, rotationPeriodS: 270743.04 })).toBe('daily-with-daylight')
  expect(selectFastRotationMode(locked)).toBe('fixed-star')
  expect(selectFastRotationMode({ ...locked, rotationPeriodS: 20997360, orbitalPeriodS: 19414166.4,
    obliquityDeg: 180 })).toBe('moving-star')
})

test('does not average a long noncircular solar day or lock an almost synchronous orbit', () => {
  expect(() => selectFastRotationMode({ ...locked, eccentricity: .04 })).toThrow(RangeError)
  expect(() => selectFastRotationMode({ ...earth, rotationPeriodS: 5 * 86400 })).toThrow(RangeError)
  expect(selectFastRotationMode({ ...locked, rotationPeriodS: locked.rotationPeriodS * 1.0005 })).toBe('moving-star')
})

test('requires the stellar longitude before constructing an explicit map', () => {
  expect(() => solveFastRotationPrototype({ columns: 360, climateInput: locked }, new Float64Array()))
    .toThrow(/longitude at the epoch/)
})

test('rejects moving-cycle options on a fixed stellar map', () => {
  expect(() => solveFastRotationPrototype({ columns: 360, climateInput: locked, movingSolarDayPhases: 24 },
    new Float64Array())).toThrow(/Moving-cycle options require a moving solar cycle/)
})

test('keeps daylight water transport on the synchronous route', () => {
  const request = { columns: 360, useSynchronousDaylightTransport: true }
  expect(() => solveFastRotationPrototype({ ...request, climateInput: earth }, new Float64Array()))
    .toThrow(/requires a fixed stellar map/)
  expect(() => solveFastRotationPrototype({ ...request, climateInput: locked,
    useColumnHumidityForMarineEvaporation: false }, new Float64Array()))
    .toThrow(/requires humidity-dependent marine evaporation/)
})

test('requires the explicit surface budget for humidity-dependent marine evaporation', () => {
  expect(() => solveFastRotationPrototype({ columns: 360, climateInput: earth,
    useColumnHumidityForMarineEvaporation: true }, new Float64Array()))
    .toThrow(/requires the explicit surface budget/)
})

test('rejects the lowest-layer land heat trial outside its paired experiment', () => {
  const request = { columns: 360, useLowestLayerForLandSensibleHeat: true }
  expect(() => solveFastRotationPrototype({ columns: 360, climateInput: locked, useLandSensibleStability: true },
    new Float64Array())).toThrow(/requires lowest-layer land sensible heat/)
  expect(() => solveFastRotationPrototype({ ...request, climateInput: locked }, new Float64Array()))
    .toThrow(/requires a moving solar cycle/)
  expect(() => solveFastRotationPrototype({ ...request, climateInput: { ...locked, rotationPeriodS: 6.5 * 86400 },
    separateLandSensibleHeat: true }, new Float64Array())).toThrow(/original exchange coefficient/)
})
