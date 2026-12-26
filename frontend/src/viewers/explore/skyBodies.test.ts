import { describe, expect, it } from 'vitest'
import { eclipticDir } from '../sky/frameFit'
import type { Vec3 } from '../sky/panProjector'
import {
  apparentSphere, bodyMagnitudeAlpha, bodyStyleColor, extrapolateDirection, extrapolationFactor,
  PHASE_DISC_STEPS, phaseDiscRGBA, predictQuaternion, quantizeIlluminated,
  SKY_BACKGROUND_DEPTH_M, SKY_BODY_DEPTH_FAR_M, SKY_BODY_DEPTH_NEAR_M, skyBodyDepthM,
  type SkyQuat,
} from './skyBodies'

const dot = (a: Vec3, b: Vec3) => a.e * b.e + a.n * b.n + a.u * b.u
const norm = (a: Vec3) => Math.hypot(a.e, a.n, a.u)

function rotateX(q: SkyQuat): [number, number, number] {
  // v' = q * v * q^-1 for v = (1, 0, 0)
  const x = 1 - 2 * (q.y * q.y + q.z * q.z)
  const y = 2 * (q.x * q.y + q.w * q.z)
  const z = 2 * (q.x * q.z - q.w * q.y)
  return [x, y, z]
}

describe('explorer sky body extrapolation', () => {
  const step = { x: 0, y: 0, z: 0, w: 1 }
  const theta = 0.4
  const turned = { x: 0, y: 0, z: Math.sin(theta / 2), w: Math.cos(theta / 2) }

  it('measures live time in sample intervals and clamps far stalls', () => {
    expect(extrapolationFactor(0, 0.002, 0.002)).toBe(0)
    expect(extrapolationFactor(0, 0.002, 0.004)).toBeCloseTo(1, 9)
    expect(extrapolationFactor(0, 0.002, 0.003)).toBeCloseTo(0.5, 9)
    expect(extrapolationFactor(0, 0.002, 0)).toBeCloseTo(-1, 9)
    expect(extrapolationFactor(0, 0.002, 1)).toBe(1)
    expect(extrapolationFactor(0, 0.002, -1)).toBe(0)
    expect(extrapolationFactor(null, 0.002, 0.004)).toBe(0)
    expect(extrapolationFactor(0, 0, 0.004)).toBe(0)
  })

  it('extrapolates the rotation forward from the current sample, not backward', () => {
    const atCur = predictQuaternion(step, turned, 0)
    expect(rotateX(atCur)[0]).toBeCloseTo(Math.cos(theta), 9)
    const ahead = predictQuaternion(step, turned, 1)
    expect(rotateX(ahead)[0]).toBeCloseTo(Math.cos(2 * theta), 9)
    expect(rotateX(ahead)[1]).toBeCloseTo(Math.sin(2 * theta), 9)
    const halfway = predictQuaternion(step, turned, 0.5)
    expect(rotateX(halfway)[0]).toBeCloseTo(Math.cos(1.5 * theta), 9)
    const behind = predictQuaternion(step, turned, -1)
    expect(rotateX(behind)[0]).toBeCloseTo(1, 9)
    expect(rotateX(behind)[1]).toBeCloseTo(0, 9)
  })

  it('extrapolates target directions along the same great-circle rotation', () => {
    const prev = eclipticDir(359, 10)
    const cur = eclipticDir(1, 12)
    const atCur = extrapolateDirection(prev, cur, 0)
    expect(atCur).toEqual(cur)
    const cosStep = dot(prev, cur)
    const ahead = extrapolateDirection(prev, cur, 1)
    expect(norm(ahead)).toBeCloseTo(1, 9)
    expect(dot(cur, ahead)).toBeCloseTo(cosStep, 9)
    const halfway = extrapolateDirection(prev, cur, 0.5)
    expect(dot(cur, halfway)).toBeCloseTo(Math.cos(Math.acos(cosStep) / 2), 9)
    const behind = extrapolateDirection(prev, cur, -1)
    for (const key of ['e', 'n', 'u'] as const) expect(behind[key]).toBeCloseTo(prev[key], 9)
    expect(extrapolateDirection(null, cur, 2)).toEqual(cur)
  })
})

describe('explorer phase disc sprites', () => {
  const size = 64
  const alphaAt = (data: Uint8ClampedArray, x: number, y: number) => data[(y * size + x) * 4 + 3]
  const rgbAt = (data: Uint8ClampedArray, x: number, y: number) => data[(y * size + x) * 4]

  it('quantizes the illuminated fraction onto the sprite grid', () => {
    expect(quantizeIlluminated(0)).toBe(0)
    expect(quantizeIlluminated(1)).toBe(PHASE_DISC_STEPS)
    expect(quantizeIlluminated(0.5)).toBe(PHASE_DISC_STEPS / 2)
    expect(quantizeIlluminated(null)).toBe(PHASE_DISC_STEPS)
    expect(quantizeIlluminated(Number.NaN)).toBe(PHASE_DISC_STEPS)
  })

  it('draws an opaque full disc, a dark new disc and a top-lit half phase', () => {
    const full = phaseDiscRGBA(PHASE_DISC_STEPS, size)
    expect(rgbAt(full, size / 2, size / 2)).toBeGreaterThan(240)
    expect(alphaAt(full, size / 2, size / 2)).toBe(255)
    const fresh = phaseDiscRGBA(0, size)
    expect(rgbAt(fresh, size / 2, size / 2)).toBeLessThan(40)
    expect(rgbAt(fresh, size / 2, size / 2)).toBeGreaterThan(0)
    expect(alphaAt(fresh, size / 2, size / 2)).toBe(255)
    const half = phaseDiscRGBA(PHASE_DISC_STEPS / 2, size)
    const top = rgbAt(half, size / 2, Math.round(size * 0.3))
    const bottom = rgbAt(half, size / 2, Math.round(size * 0.7))
    expect(top).toBeGreaterThan(200)
    expect(bottom).toBeLessThan(40)
    expect(alphaAt(half, size / 2, Math.round(size * 0.7))).toBe(255)
    expect(alphaAt(full, 0, 0)).toBe(0)
  })

  it('maps apparent magnitude to a stable opacity floor', () => {
    expect(bodyMagnitudeAlpha(-19.9)).toBe(1)
    expect(bodyMagnitudeAlpha(-2)).toBe(1)
    expect(bodyMagnitudeAlpha(2)).toBeCloseTo(0.5, 6)
    expect(bodyMagnitudeAlpha(10)).toBe(0.18)
    expect(bodyMagnitudeAlpha(Number.NaN)).toBe(1)
  })
})

it('projects the same physical sphere from the observer and from a close fly-by', () => {
  const diameter = Math.atan(1 / 10) * 360 / Math.PI
  const sphere = apparentSphere(diameter, 1000, 200)
  expect(sphere.radiusKm).toBeCloseTo(100)
  expect(sphere.halfAngle).toBeCloseTo(Math.PI / 6)
  expect(skyBodyDepthM(200)).toBe(200000)
  expect(Number.isFinite(apparentSphere(diameter, 1000, 99).halfAngle)).toBe(true)
})

describe('explorer sky dome depths', () => {
  it('keeps body depths monotonic in observer distance behind the starfield', () => {
    const nearBody = skyBodyDepthM(718169)
    const glint = skyBodyDepthM(874869)
    const star = skyBodyDepthM(51658049)
    const dwarf = skyBodyDepthM(2321268747)
    expect(nearBody).toBeGreaterThanOrEqual(SKY_BODY_DEPTH_NEAR_M)
    expect(nearBody).toBeLessThan(glint)
    expect(glint).toBeLessThan(star)
    expect(star).toBeLessThan(dwarf)
    expect(dwarf).toBeLessThanOrEqual(SKY_BODY_DEPTH_FAR_M)
    expect(SKY_BODY_DEPTH_FAR_M).toBeLessThan(SKY_BACKGROUND_DEPTH_M)
    expect(skyBodyDepthM(0)).toBe(SKY_BODY_DEPTH_NEAR_M)
  })
})

describe('explorer sky body colors', () => {
  it('uses authored planet types and neutral satellite tones', () => {
    expect(bodyStyleColor({ body_type: 'planet', planet_type: 'gas_giant' })).toBe('#c49a63')
    expect(bodyStyleColor({ body_type: 'planet', planet_type: 'ice_giant' })).toBe('#5fa8d3')
    expect(bodyStyleColor({ body_type: 'natural_satellite', planet_type: 'terrestrial' })).toBe('#c2cbd8')
    expect(bodyStyleColor({ body_type: 'dwarf_planet' })).toBe('#b9b2a4')
    expect(bodyStyleColor(null)).toBe('#c6d2e6')
    const dry = bodyStyleColor({ body_type: 'planet', planet_type: 'terrestrial', hydrosphere: { water_coverage: 0 } })
    const wet = bodyStyleColor({ body_type: 'planet', planet_type: 'terrestrial', hydrosphere: { water_coverage: 1 } })
    expect(dry).not.toBe(wet)
    expect(wet).toBe('#4073b3')
  })
})
