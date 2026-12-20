/**
 * Pure geometry and colour profile for the explorer's galactic band.
 *
 * The background sky defines the band as a great circle around a pole in the
 * ecliptic catalogue frame with an angular width and peak brightness.  The
 * explorer draws it as a camera-relative ribbon on the background sky dome,
 * sampling a cross-band profile that mirrors the 2D sky view: a soft outer
 * glow plus a narrower core.
 */

import type { Vec3 } from '../sky/panProjector'

export const GALACTIC_BAND_RADIUS_FACTOR = 1.05
export const GALACTIC_BAND_HALF_WIDTH_FACTOR = 1.5
const DEG = Math.PI / 180

export interface GalacticBandRibbon {
  positions: Float64Array
  normals: Float32Array
  st: Float32Array
  indices: Uint16Array
}

function finitePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v.e, v.n, v.u)
  if (!(len > 0) || !Number.isFinite(len)) return { e: 1, n: 0, u: 0 }
  return { e: v.e / len, n: v.n / len, u: v.u / len }
}

/** Orthonormal basis of the galactic plane from its ecliptic pole. */
export function galacticBandBasis(
  poleUnit: readonly [number, number, number],
): [Vec3, Vec3, Vec3] {
  const pole = normalize({ e: poleUnit[0], n: poleUnit[1], u: poleUnit[2] })
  const seed: Vec3 = Math.abs(pole.u) < 0.9 ? { e: 0, n: 0, u: 1 } : { e: 1, n: 0, u: 0 }
  const dot = seed.e * pole.e + seed.n * pole.n + seed.u * pole.u
  const e1 = normalize({
    e: seed.e - dot * pole.e,
    n: seed.n - dot * pole.n,
    u: seed.u - dot * pole.u,
  })
  const e2 = normalize({
    e: pole.n * e1.u - pole.u * e1.n,
    n: pole.u * e1.e - pole.e * e1.u,
    u: pole.e * e1.n - pole.n * e1.e,
  })
  return [pole, e1, e2]
}

/** Half-width of the rendered ribbon: wide enough for the outer glow tails. */
export function galacticBandHalfWidthDeg(widthDeg: number): number {
  return finitePositive(widthDeg, 12) * GALACTIC_BAND_HALF_WIDTH_FACTOR
}

/** Gaussian widths matching the sky viewer's blurred outer stroke and core. */
export function galacticBandSigmasDeg(widthDeg: number): { outer: number; core: number } {
  const width = finitePositive(widthDeg, 12)
  return {
    outer: Math.hypot((1.45 * width) / Math.sqrt(12), width / 4.2),
    core: Math.hypot((0.45 * width) / Math.sqrt(12), width / 9),
  }
}

/** Straight-alpha RGBA for a point `across` in [-1, 1] of the band ribbon. */
export function galacticBandColorAt(
  across: number,
  widthDeg: number,
  brightness: number,
): [number, number, number, number] {
  const halfWidth = galacticBandHalfWidthDeg(widthDeg)
  const angle = Math.abs(Math.max(-1, Math.min(1, across))) * halfWidth
  const { outer, core } = galacticBandSigmasDeg(widthDeg)
  const scale = clamp01(Number.isFinite(brightness) ? brightness : 0)
  const alphaOuter = 0.28 * scale * Math.exp(-0.5 * (angle / outer) ** 2)
  const alphaCore = 0.22 * scale * Math.exp(-0.5 * (angle / core) ** 2)
  const total = alphaOuter + alphaCore
  const alpha = 1 - (1 - alphaOuter) * (1 - alphaCore)
  if (!(total > 1e-9)) return [232, 238, 255, 0]
  const red = (186 * alphaOuter + 232 * alphaCore) / total
  const green = (204 * alphaOuter + 238 * alphaCore) / total
  const blue = (245 * alphaOuter + 255 * alphaCore) / total
  return [Math.round(red), Math.round(green), Math.round(blue), Math.round(alpha * 255)]
}

/** Build the great-circle ribbon for one pole in the ecliptic frame. */
export function buildGalacticBandRibbon(
  poleUnit: readonly [number, number, number],
  widthDeg: number,
  radiusM: number,
  segments = 180,
  rows = 12,
): GalacticBandRibbon {
  const [pole, e1, e2] = galacticBandBasis(poleUnit)
  const segs = Math.max(8, Math.min(360, Math.round(segments)))
  const acrossRows = Math.max(2, Math.min(64, Math.round(rows)))
  const halfRad = galacticBandHalfWidthDeg(widthDeg) * DEG
  const count = (segs + 1) * (acrossRows + 1)
  const positions = new Float64Array(count * 3)
  const normals = new Float32Array(count * 3)
  const st = new Float32Array(count * 2)
  const indices = new Uint16Array(segs * acrossRows * 6)
  let index = 0
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2
    const cosTheta = Math.cos(theta)
    const sinTheta = Math.sin(theta)
    const centerE = cosTheta * e1.e + sinTheta * e2.e
    const centerN = cosTheta * e1.n + sinTheta * e2.n
    const centerU = cosTheta * e1.u + sinTheta * e2.u
    for (let j = 0; j <= acrossRows; j++) {
      const rowT = j / acrossRows
      const phi = (rowT * 2 - 1) * halfRad
      const cosPhi = Math.cos(phi)
      const sinPhi = Math.sin(phi)
      const dirE = cosPhi * centerE + sinPhi * pole.e
      const dirN = cosPhi * centerN + sinPhi * pole.n
      const dirU = cosPhi * centerU + sinPhi * pole.u
      const vertex = i * (acrossRows + 1) + j
      positions[vertex * 3] = dirE * radiusM
      positions[vertex * 3 + 1] = dirN * radiusM
      positions[vertex * 3 + 2] = dirU * radiusM
      normals[vertex * 3] = dirE
      normals[vertex * 3 + 1] = dirN
      normals[vertex * 3 + 2] = dirU
      st[vertex * 2] = i / segs
      st[vertex * 2 + 1] = rowT
    }
  }
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < acrossRows; j++) {
      const a = i * (acrossRows + 1) + j
      const b = a + 1
      const c = a + acrossRows + 1
      const d = c + 1
      indices[index++] = a
      indices[index++] = c
      indices[index++] = b
      indices[index++] = b
      indices[index++] = c
      indices[index++] = d
    }
  }
  return { positions, normals, st, indices }
}
