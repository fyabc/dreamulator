/**
 * Pure helpers for the explorer's sky bodies: per-frame extrapolation between
 * ephemeris samples, phase-disc sprite pixels and body base colors.  Kept free
 * of Cesium/DOM types so the math and appearance rules are unit-testable.
 */

import { starColorCss } from '../sky/bodyColor'
import type { Vec3 } from '../sky/panProjector'

export interface SkyQuat {
  x: number
  y: number
  z: number
  w: number
}

/** Authored body fields used for sky colors (joined from planets.yaml). */
export interface SkyBodyStyle {
  body_type?: string | null
  planet_type?: string | null
  hydrosphere?: { water_coverage?: number | null } | null
}

export const PHASE_DISC_STEPS = 64
export const PHASE_DISC_SIZE = 192
/** Disc radius as a fraction of the square sprite's half-size. */
export const PHASE_DISC_FILL = 0.94
export const PHASE_DISC_MIN_PX = 2.5
export const PHASE_DISC_MAX_PX = 420
/** Faint brightness floor for the unlit side (RGB, opaque silhouette). */
const PHASE_UNLIT_INTENSITY = 0.1

/** Camera-relative sky-dome depths.  Bodies are placed at monotonic depths of
 *  their real observer distance so opaque phase discs keep the true occlusion
 *  order; the background starfield sits farther than every body. */
export const SKY_BODY_DEPTH_NEAR_M = 2.0e7
export const SKY_BODY_DEPTH_FAR_M = 6.5e7
export const SKY_BACKGROUND_DEPTH_M = 9.0e7

export function skyBodyDepthM(distanceKm: number): number {
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) return SKY_BODY_DEPTH_NEAR_M
  const logDistance = Math.log10(distanceKm)
  const t = Math.max(0, Math.min(1, (logDistance - 3) / 7))
  return SKY_BODY_DEPTH_NEAR_M + t * (SKY_BODY_DEPTH_FAR_M - SKY_BODY_DEPTH_NEAR_M)
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function smoothStep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

/**
 * Fractional offset from the current ephemeris sample, in sample intervals:
 * 0 = current sample, 1 = the next sample, -1 = previous.
 * Matches the original renderer's guard: samples stalled far from the live
 * clock fall back to the interval [0, 1] instead of spinning wildly.
 */
export function extrapolationFactor(
  prevAtDays: number | null,
  curAtDays: number,
  liveAtDays: number | null,
): number {
  if (liveAtDays === null || !Number.isFinite(liveAtDays) || prevAtDays === null) return 0
  const span = curAtDays - prevAtDays
  if (!(Math.abs(span) > 1e-9)) return 0
  let s = (liveAtDays - curAtDays) / span
  if (s > 2 || s < -1) s = clamp01(s)
  if (Math.abs(s) < 1e-9) return 0
  return s
}

function quatMultiply(
  a: SkyQuat,
  b: SkyQuat,
): SkyQuat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  }
}

function normalizeQuat(q: SkyQuat): SkyQuat {
  const len = Math.hypot(q.x, q.y, q.z, q.w)
  if (!(len > 0) || !Number.isFinite(len)) return { x: 0, y: 0, z: 0, w: 1 }
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len }
}

function quatFromAxisAngle(axis: SkyQuat, angle: number): SkyQuat {
  const len = Math.hypot(axis.x, axis.y, axis.z)
  if (!(len > 0)) return { x: 0, y: 0, z: 0, w: 1 }
  const half = angle / 2
  const s = Math.sin(half) / len
  return { x: axis.x * s, y: axis.y * s, z: axis.z * s, w: Math.cos(half) }
}

/** Quaternion of the ecliptic→planet-fixed rotation at `factor` intervals
 *  beyond the current sample: Δ^factor · cur where Δ = cur · prev⁻¹. */
export function predictQuaternion(
  prev: SkyQuat | null,
  cur: SkyQuat,
  factor: number,
): SkyQuat {
  if (!prev || Math.abs(factor) < 1e-9) return { ...cur }
  const invPrev: SkyQuat = { x: -prev.x, y: -prev.y, z: -prev.z, w: prev.w }
  const delta = normalizeQuat(quatMultiply(cur, invPrev))
  const half = Math.acos(Math.max(-1, Math.min(1, delta.w)))
  const sinHalf = Math.sin(half)
  if (sinHalf < 1e-7) return { ...cur }
  const axis: SkyQuat = {
    x: delta.x / sinHalf,
    y: delta.y / sinHalf,
    z: delta.z / sinHalf,
    w: 0,
  }
  return normalizeQuat(quatMultiply(quatFromAxisAngle(axis, 2 * half * factor), cur))
}

/**
 * Extrapolate a target's ecliptic unit direction between the last two samples
 * by continuing their great-circle rotation (Rodrigues): factor 0 = cur,
 * 1 = the next sample extrapolated along the same angular rate, -1 = prev.
 * A spherical rotation keeps fast time-lapse orbits coherent where linear
 * longitude/latitude extrapolation bends.
 */
export function extrapolateDirection(
  prev: Vec3 | null,
  cur: Vec3,
  factor: number,
): Vec3 {
  if (!prev || Math.abs(factor) < 1e-9) return cur
  const ax = prev.n * cur.u - prev.u * cur.n
  const ay = prev.u * cur.e - prev.e * cur.u
  const az = prev.e * cur.n - prev.n * cur.e
  const sinAngle = Math.hypot(ax, ay, az)
  const angle = Math.atan2(sinAngle, prev.e * cur.e + prev.n * cur.n + prev.u * cur.u)
  if (!(sinAngle > 1e-12) || Math.abs(angle) < 1e-9) return cur
  const kx = ax / sinAngle
  const ky = ay / sinAngle
  const kz = az / sinAngle
  const theta = angle * factor
  const c = Math.cos(theta)
  const s = Math.sin(theta)
  const dotKC = kx * cur.e + ky * cur.n + kz * cur.u
  const crossE = ky * cur.u - kz * cur.n
  const crossN = kz * cur.e - kx * cur.u
  const crossU = kx * cur.n - ky * cur.e
  return {
    e: cur.e * c + crossE * s + kx * dotKC * (1 - c),
    n: cur.n * c + crossN * s + ky * dotKC * (1 - c),
    u: cur.u * c + crossU * s + kz * dotKC * (1 - c),
  }
}

/** Quantize the illuminated fraction into the cached phase-disc sprite grid. */
export function quantizeIlluminated(fraction: number | null | undefined): number {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) {
    return PHASE_DISC_STEPS
  }
  return Math.round(clamp01(fraction) * PHASE_DISC_STEPS)
}

/**
 * RGBA sprite for one quantized illuminated fraction.  The bright limb points
 * toward the top of the sprite; the caller rotates the billboard so that top
 * faces the star on screen.  Brightness lives in RGB (lit limb, gentle limb
 * darkening, faint dark-side floor) while alpha is the anti-aliased disc
 * coverage: the disc interior is fully opaque so it writes depth and hides
 * everything that is actually behind it, and the billboard color supplies the
 * body tint.  One sprite per phase step is shared by all bodies.
 */
export function phaseDiscRGBA(step: number, size = PHASE_DISC_SIZE): Uint8ClampedArray {
  const clampedStep = Math.max(0, Math.min(PHASE_DISC_STEPS, Math.round(step)))
  const k = clampedStep / PHASE_DISC_STEPS
  const alpha = Math.acos(Math.max(-1, Math.min(1, 2 * k - 1)))
  const sinA = Math.sin(alpha)
  const cosA = Math.cos(alpha)
  const data = new Uint8ClampedArray(size * size * 4)
  const half = size / 2
  const radius = half * PHASE_DISC_FILL
  const aa = 1.25 / radius
  const limit = (1 + aa) * (1 + aa)
  for (let py = 0; py < size; py++) {
    const v = (half - (py + 0.5)) / radius
    for (let px = 0; px < size; px++) {
      const u = ((px + 0.5) - half) / radius
      const r2 = u * u + v * v
      if (r2 >= limit) continue
      const rr = Math.sqrt(r2)
      const interior = 1 - smoothStep(1 - aa, 1 + aa, rr)
      if (interior <= 0) continue
      const z = Math.sqrt(Math.max(0, 1 - Math.min(1, r2)))
      // n·L with the star projected toward +v (sprite top).
      const dotNL = v * sinA + z * cosA
      const lit = smoothStep(-0.02, 0.04, dotNL)
      const limb = 0.84 + 0.16 * z
      const intensity = PHASE_UNLIT_INTENSITY + (1 - PHASE_UNLIT_INTENSITY) * lit * limb
      const channel = Math.round(255 * intensity)
      const index = (py * size + px) * 4
      data[index] = channel
      data[index + 1] = channel
      data[index + 2] = channel
      data[index + 3] = Math.round(255 * interior)
    }
  }
  return data
}

/** Alpha from apparent magnitude alone (phase shading comes from the sprite). */
export function bodyMagnitudeAlpha(magnitude: number): number {
  if (!Number.isFinite(magnitude)) return 1
  if (magnitude < -2) return 1
  return Math.max(0.18, Math.min(1, (6 - magnitude) / 8))
}

function rgbHex(r: number, g: number, b: number): string {
  const hex = (value: number) => Math.round(clamp01(value) * 255).toString(16).padStart(2, '0')
  return `#${hex(r)}${hex(g)}${hex(b)}`
}

/** Base tint for a non-star sky body: authored planet type where available,
 *  neutral tones for satellites and unknown bodies. */
export function bodyStyleColor(style: SkyBodyStyle | null | undefined): string {
  if (!style) return '#c6d2e6'
  if (style.body_type === 'natural_satellite') return '#c2cbd8'
  if (style.body_type === 'dwarf_planet' || style.body_type === 'dwarf') return '#b9b2a4'
  switch (style.planet_type?.toLowerCase()) {
    case 'gas_giant':
      return '#c49a63'
    case 'ice_giant':
      return '#5fa8d3'
    case 'ocean_world':
      return '#2a5db0'
    case 'terrestrial': {
      const water = style.hydrosphere?.water_coverage
      if (typeof water === 'number' && Number.isFinite(water)) {
        const w = clamp01(water)
        return rgbHex(0.25 + (1 - w) * 0.35, 0.3 + w * 0.15, 0.15 + w * 0.55)
      }
      return '#b6ad9c'
    }
    default:
      return '#c6d2e6'
  }
}

export function starBodyColor(temperatureK: number | null | undefined): string {
  return starColorCss(temperatureK)
}
