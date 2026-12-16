import { describe, expect, it } from 'vitest'
import { horizonColor, scatteringMix, zenithColor } from './atmosphereSky'

describe('atmosphere sky colours', () => {
  it('maps surface pressure to a saturating scattering mix', () => {
    expect(scatteringMix(0)).toBe(0)
    expect(scatteringMix(undefined)).toBeCloseTo(1 - Math.exp(-1.2), 6)
    expect(scatteringMix(1)).toBeCloseTo(1 - Math.exp(-1.2), 6)
    expect(scatteringMix(10)).toBeGreaterThan(0.99)
    expect(scatteringMix(-5)).toBe(0)
  })

  it('fades the horizon from space black toward daylight blue with pressure', () => {
    const sum = (c: { r: number; g: number; b: number }) => c.r + c.g + c.b
    const vacuum = horizonColor(0)
    const earth = horizonColor(1)
    const thick = horizonColor(5)
    expect(sum(vacuum)).toBeLessThan(sum(earth))
    expect(sum(earth)).toBeLessThan(sum(thick))
    expect(earth.b).toBeGreaterThan(vacuum.b)
    expect(thick.b).toBeGreaterThanOrEqual(earth.b)
  })

  it('keeps the zenith darker than the horizon at the same pressure', () => {
    const horizon = horizonColor(1)
    const zenith = zenithColor(1)
    expect(zenith.b).toBeGreaterThan(0)
    expect(horizon.r + horizon.g + horizon.b).toBeGreaterThan(zenith.r + zenith.g + zenith.b)
  })
})
