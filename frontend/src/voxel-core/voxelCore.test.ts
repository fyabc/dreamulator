import { describe, expect, it } from 'vitest'
import recipeJson from './voxelRecipe.json'
import { recipe } from './voxelRecipe.ts'
import { hashDraw, fbmValueNoise2D, rintHalfEven } from './voxelNoise.ts'
import { climateBiomeIds } from './voxelClimate.ts'
import { computeWindowScalars, chunkFields, type ChunkFields } from './voxelFields.ts'
import { encodeChunk, decodeChunk, encodeOverview, decodeOverview, FLAG_CLIMATE } from './voxelFormat.ts'
import { landSeaMask } from './voxelColumns.ts'

describe('voxel recipe single source', () => {
  it('TS mirror deep-equals the canonical JSON', () => {
    expect(recipe).toEqual(recipeJson)
  })
})

describe('hash RNG', () => {
  it('is deterministic and in [0,1)', () => {
    const a = hashDraw(42, 1001, 17, 23, 0)
    expect(a).toBe(hashDraw(42, 1001, 17, 23, 0))
    expect(a).toBeGreaterThanOrEqual(0)
    expect(a).toBeLessThan(1)
    expect(hashDraw(42, 1001, 17, 23, 0)).not.toBe(hashDraw(42, 1001, 18, 23, 0))
  })

  it('rintHalfEven rounds half to even (numpy rint)', () => {
    expect(rintHalfEven(2.5)).toBe(2)
    expect(rintHalfEven(3.5)).toBe(4)
    expect(rintHalfEven(-2.5)).toBe(-2)
    expect(rintHalfEven(-1.5)).toBe(-2)
    expect(rintHalfEven(2.4)).toBe(2)
    expect(rintHalfEven(2.6)).toBe(3)
  })
})

describe('fbm chunk-local consistency', () => {
  it('a patch matches the corresponding whole-window sub-region', () => {
    const whole = fbmValueNoise2D(64, 64, 142)
    const patch = fbmValueNoise2D(16, 16, 142, 16, 32)
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        expect(patch[z * 16 + x]).toBeCloseTo(whole[(32 + z) * 64 + (16 + x)], 5)
      }
    }
  })
})

describe('climate biome assignment', () => {
  it('assigns Köppen-lite classes on land, keeps ocean base', () => {
    // hot dry → desert; hot wet → jungle; cold → snowy_plains; ocean stays ocean
    const t = [25, 25, -5, 15]
    const p = [100, 2500, 800, 1000]
    const e = [50, 50, 50, -50]
    const sl = [0.1, 0.1, 0.1, 0.1]
    const base = [3, 3, 3, 0]
    const out = climateBiomeIds(t, p, e, sl, base)
    expect(Array.from(out)).toEqual([8, 10, 12, 0])
  })
})

function syntheticFields(): ChunkFields {
  const halo = 6
  const ps = 16 + 2 * halo
  const elev = new Float32Array(ps * ps)
  for (let i = 0; i < ps * ps; i++) elev[i] = (i % ps) < ps / 2 ? 200 : -40
  const scalars = computeWindowScalars(elev, ps, ps, { spanKm: 10 })
  return chunkFields({
    elevPatch: elev, scalars, cx: 0, cz: 0, seed: 42, halo, riverOnset: 3000, trees: true,
  })
}

describe('chunk fields', () => {
  it('keeps the shallow-sea guard (submerged surface below sea level)', () => {
    const f = syntheticFields()
    const sea = recipe.seaLevelY
    for (let i = 0; i < 256; i++) {
      // left half land, right half sea in the synthetic patch
      const x = i % 16
      if (x >= 8) expect(f.surfY[i]).toBeLessThanOrEqual(sea - 1)
    }
    const mask = landSeaMask(f)
    expect(mask.some((v) => v === 1)).toBe(true)
  })
})

describe('VXC1 format', () => {
  it('round-trips a chunk', () => {
    const f = syntheticFields()
    const bytes = encodeChunk(f, 3, 7, 0, FLAG_CLIMATE)
    const d = decodeChunk(bytes)
    expect(d.cx).toBe(3)
    expect(d.cz).toBe(7)
    expect(d.flags).toBe(FLAG_CLIMATE)
    expect(Array.from(d.surfY)).toEqual(Array.from(f.surfY))
    expect(Array.from(d.surfBlock)).toEqual(Array.from(f.surfBlock))
    expect(Array.from(d.waterTop)).toEqual(Array.from(f.waterTop))
    expect(Array.from(d.biome4)).toEqual(Array.from(f.biome4))
    expect(Array.from(d.border)).toEqual(Array.from(f.border))
    expect(d.overlays).toEqual(f.overlays)
  })

  it('round-trips an overview bundle', () => {
    const f = syntheticFields()
    const c0 = encodeChunk(f, 0, 0, 3, 0)
    const c1 = encodeChunk(f, 1, 0, 3, 0)
    const bundle = encodeOverview([c0, c1])
    const parts = decodeOverview(bundle)
    expect(parts.length).toBe(2)
    expect(decodeChunk(parts[0]).cx).toBe(0)
    expect(decodeChunk(parts[1]).cx).toBe(1)
  })
})