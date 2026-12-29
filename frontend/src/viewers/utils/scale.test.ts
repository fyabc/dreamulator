import { describe, expect, it } from 'vitest'
import { computeOrbitPath, computeOrbitalPosition, orbitalAnomalyDeg } from './scale'

describe('stellar orbital time', () => {
  it('converts elapsed days into a mean-anomaly offset', () => {
    expect(orbitalAnomalyDeg(100, 25)).toBe(90)
    expect(orbitalAnomalyDeg(100, 0)).toBe(0)
    expect(orbitalAnomalyDeg(undefined, 25)).toBe(0)
    expect(orbitalAnomalyDeg(0, 25)).toBe(0)
    expect(orbitalAnomalyDeg(100, Number.NaN)).toBe(0)
  })

  it('draws the reference plane for heightmap catalogs without an inclination', () => {
    const orbit = { semi_major_axis_au: 1, eccentricity: 0 }
    expect(computeOrbitPath(orbit)).toEqual(computeOrbitPath({ ...orbit, inclination_deg: 0 }))
  })

  it('moves a body along its orbit with time', () => {
    const orbit = { semi_major_axis_au: 1, eccentricity: 0, inclination_deg: 0, mean_anomaly_epoch_deg: 0 }
    const atEpoch = computeOrbitalPosition(orbit, orbitalAnomalyDeg(100, 0))
    const quarter = computeOrbitalPosition(orbit, orbitalAnomalyDeg(100, 25))
    expect(atEpoch[0]).toBeCloseTo(1, 9)
    expect(atEpoch[2]).toBeCloseTo(0, 9)
    expect(quarter[0]).toBeCloseTo(0, 9)
    expect(quarter[2]).toBeCloseTo(1, 9)
  })
})

it('draws the same closed ellipse at any epoch, including highly eccentric orbits', () => {
  const path = computeOrbitPath({ semi_major_axis_au: 1, eccentricity: 0.99, mean_anomaly_epoch_deg: 137 })
  expect(path[0][0]).toBeCloseTo(0.01, 9)
  expect(path[64][0]).toBeCloseTo(-1.99, 9)
  expect(path[128][0]).toBeCloseTo(0.01, 9)
  expect(path.every(point => point.every(Number.isFinite))).toBe(true)
})
