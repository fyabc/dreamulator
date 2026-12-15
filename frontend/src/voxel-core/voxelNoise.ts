/**
 * Chunk-local, order-independent noise for voxelization.
 *
 * The MC exporter's sequential `default_rng` is replaced on both ends by a
 * counter-based integer hash keyed on (seed, salt, global_x, global_z, draw_index)
 * — the same technique as the ore hash. This makes noise lattices and vegetation
 * chunk-local and vectorizable: any chunk patch evaluates identically to the whole
 * window grid. Bit-exact with the numpy dual via 32-bit integer ops (Math.imul).
 */

import { recipe } from './voxelRecipe.ts'

/** Deterministic hash draw in [0, 1). All products are mod 2^32 (Math.imul). */
export function hashDraw(seed: number, salt: number, x: number, z: number, i: number): number {
  const r = recipe.hashRng
  let h = (Math.imul(seed, r.seedMult) ^ Math.imul(salt, r.saltMult) ^ Math.imul(x, r.xMult)
    ^ Math.imul(z, r.zMult) ^ Math.imul(i, r.iMult)) | 0
  h = Math.imul(h ^ (h >>> 16), r.mix1)
  h = Math.imul(h ^ (h >>> 13), r.mix2)
  h = (h ^ (h >>> 16)) >>> 0
  return h / 4294967296
}

/** numpy rint semantics: round half to even (Math.round is wrong at .5). */
export function rintHalfEven(x: number): number {
  const f = Math.floor(x)
  const diff = x - f
  if (diff < 0.5) return f
  if (diff > 0.5) return f + 1
  return f % 2 === 0 ? f : f + 1
}

const smoothstep = (t: number): number => t * t * (3 - 2 * t)

/**
 * Multi-octave value noise in [-1, 1], reproducing `_fbm_value_noise_2d`
 * (minecraft_export.py:286–314) with hash lattices in GLOBAL coordinates so any
 * chunk patch (originX/originZ offset) matches the whole-window grid bit-for-bit.
 * Octave cells [32,12,5], amp 0.55 × 0.5^k, smoothstep interpolation, normalized
 * by total amplitude. Lattice value = 2*hashDraw(seed, octaveIndex, gx, gy, 0) - 1.
 */
export function fbmValueNoise2D(
  height: number,
  width: number,
  seed: number,
  originX = 0,
  originZ = 0,
): Float32Array {
  const out = new Float32Array(height * width)
  const { octaveCells, amp0, ampDecay } = recipe.noise
  let totalAmp = 0
  for (let octave = 0; octave < octaveCells.length; octave++) {
    const cell = octaveCells[octave]
    const amp = amp0 * ampDecay ** octave
    totalAmp += amp
    const lattice = (gy: number, gx: number): number => 2 * hashDraw(seed, octave, gx, gy, 0) - 1
    for (let z = 0; z < height; z++) {
      const ys = (originZ + z) / cell
      const y0 = Math.floor(ys)
      const fy = smoothstep(ys - y0)
      for (let x = 0; x < width; x++) {
        const xs = (originX + x) / cell
        const x0 = Math.floor(xs)
        const fx = smoothstep(xs - x0)
        const v00 = lattice(y0, x0)
        const v10 = lattice(y0, x0 + 1)
        const v01 = lattice(y0 + 1, x0)
        const v11 = lattice(y0 + 1, x0 + 1)
        const top = v00 + (v10 - v00) * fx
        const bot = v01 + (v11 - v01) * fx
        out[z * width + x] += amp * (top + (bot - top) * fy)
      }
    }
  }
  const norm = Math.max(totalAmp, 1e-6)
  for (let i = 0; i < out.length; i++) out[i] /= norm
  return out
}