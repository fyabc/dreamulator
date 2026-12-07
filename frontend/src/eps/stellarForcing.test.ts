import { expect, it } from 'vitest'
import { createT21SpectralTransform } from './spectralTransform'
import { createT21StellarForcing, type StellarOrbit } from './stellarForcing'

const { grid, areaMean } = createT21SpectralTransform(6_371_220)
const { longitudesRad, latitudeSines } = grid
const quarterTurn = Math.PI / 2
const orbit: StellarOrbit = {
  fluxAtSemimajorAxisWPerM2: 1361, orbitalPeriodS: 365.25 * 86_400, rotationRadPerS: 0,
  eccentricity: 0, obliquityRad: 0, periapsisSolarLongitudeRad: 0, epochMeanAnomalyRad: 0,
  epochPrimeMeridianRightAscensionRad: 0,
}
const middleRow = latitudeSines.length / 2 * longitudesRad.length

it('uses the illuminated hemisphere, east-positive longitude, and the projected disk area', () => {
  const evaluate = createT21StellarForcing(grid, { ...orbit, epochPrimeMeridianRightAscensionRad: -quarterTurn })
  const { zenithCosine, incomingShortwaveWPerM2 } = evaluate(0)
  const east = middleRow + longitudesRad.length / 4
  const west = middleRow + 3 * longitudesRad.length / 4
  expect(zenithCosine[east]).toBeCloseTo(Math.sqrt(1 - latitudeSines[latitudeSines.length / 2] ** 2), 14)
  expect(zenithCosine[west]).toBeCloseTo(-zenithCosine[east], 14)
  expect(incomingShortwaveWPerM2[west]).toBe(0)
  expect(Math.abs(areaMean(incomingShortwaveWPerM2) / orbit.fluxAtSemimajorAxisWPerM2 - 0.25)).toBeLessThan(0.0003)
})

it('moves the substellar longitude westward during prograde rotation', () => {
  const evaluate = createT21StellarForcing(grid, { ...orbit, rotationRadPerS: 4 * quarterTurn / 86_400 })
  const after = evaluate(86_400 / 4).zenithCosine
  expect(after[middleRow + 3 * longitudesRad.length / 4]).toBeGreaterThan(0.99)
  expect(after[middleRow + longitudesRad.length / 4]).toBeLessThan(-0.99)
})

it('has stationary day and night for circular, untilted synchronous rotation', () => {
  const evaluate = createT21StellarForcing(grid, { ...orbit, rotationRadPerS: 2 * Math.PI / orbit.orbitalPeriodS })
  const initial = evaluate(0).incomingShortwaveWPerM2
  for (const elapsedS of [123, orbit.orbitalPeriodS / 4, 1.75 * orbit.orbitalPeriodS]) {
    const current = evaluate(elapsedS).incomingShortwaveWPerM2
    expect(current.every((flux, index) => Math.abs(flux - initial[index]) < 2e-12)).toBe(true)
  }
})

it('tilts the lit hemisphere toward alternate poles across the year', () => {
  const evaluate = createT21StellarForcing(grid, { ...orbit, obliquityRad: Math.PI / 3 })
  const north = evaluate(orbit.orbitalPeriodS / 4).zenithCosine
  const south = evaluate(3 * orbit.orbitalPeriodS / 4).zenithCosine
  expect(north[0]).toBeGreaterThan(0.8)
  expect(south[0]).toBeLessThan(-0.8)
})

it('solves the eccentric orbit and applies inverse-square flux', () => {
  const evaluate = createT21StellarForcing(grid, { ...orbit, eccentricity: 0.8 })
  const periapsis = evaluate(0)
  const apoapsis = evaluate(orbit.orbitalPeriodS / 2)
  expect(periapsis.distanceOverSemimajorAxis).toBeCloseTo(0.2, 14)
  expect(apoapsis.distanceOverSemimajorAxis).toBeCloseTo(1.8, 14)
  expect(periapsis.incomingNormalIrradianceWPerM2 / apoapsis.incomingNormalIrradianceWPerM2).toBeCloseTo(81, 12)
  const meanForQuarterEccentricAnomaly = quarterTurn - 0.8
  const offAxis = evaluate(orbit.orbitalPeriodS * meanForQuarterEccentricAnomaly / (2 * Math.PI))
  expect(offAxis.distanceOverSemimajorAxis).toBeCloseTo(1, 14)
  expect(offAxis.zenithCosine[middleRow]).toBeCloseTo(-0.8 * Math.sqrt(1 - latitudeSines[latitudeSines.length / 2] ** 2), 14)
})

it('rejects unbound orbits and nonfinite clock values, and permits zero incident flux', () => {
  expect(() => createT21StellarForcing(grid, { ...orbit, eccentricity: 1 })).toThrow(RangeError)
  expect(() => createT21StellarForcing(grid, { ...orbit, orbitalPeriodS: 0 })).toThrow(RangeError)
  const evaluate = createT21StellarForcing(grid, { ...orbit, fluxAtSemimajorAxisWPerM2: 0 })
  expect(() => evaluate(Infinity)).toThrow(RangeError)
  expect(evaluate(0).incomingShortwaveWPerM2.every(flux => flux === 0)).toBe(true)
})
