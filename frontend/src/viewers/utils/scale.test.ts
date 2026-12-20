import { describe, expect, it } from 'vitest'
import { computeOrbitalPosition, orbitalAnomalyDeg } from './scale'

describe('stellar orbital time', () => {
  it('converts elapsed days into a mean-anomaly offset', () => {
    expect(orbitalAnomalyDeg(100, 25)).toBe(90)
    expect(orbitalAnomalyDeg(100, 0)).toBe(0)
    expect(orbitalAnomalyDeg(undefined, 25)).toBe(0)
    expect(orbitalAnomalyDeg(0, 25)).toBe(0)
    expect(orbitalAnomalyDeg(100, Number.NaN)).toBe(0)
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
