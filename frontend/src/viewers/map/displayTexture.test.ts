import { describe, expect, it } from 'vitest'
import { displayTextureTier } from './displayTexture'
import type { MapMetadata } from './types'

const meta: MapMetadata = {
  planet_id: 'p', projection: 'equirectangular', width: 4096, height: 2048,
  elevation_min_m: -11000, elevation_max_m: 9000, sea_level_m: 0,
  voronoi_seed: 1, voronoi_num_cells: 200_000,
  display_color: 'display/colour.jpg', display_width: 16384, display_height: 8192,
}

const caps = (maxTextureSize: number, lowMemory = false, isDesktop = true) =>
  ({ maxTextureSize, lowMemory, isDesktop })

describe('display texture tier', () => {
  it('falls back to the bake path without a display product', () => {
    expect(displayTextureTier(undefined, caps(16384))).toEqual({ source: 'bake' })
    expect(displayTextureTier({ ...meta, display_color: null }, caps(16384)))
      .toEqual({ source: 'bake' })
    expect(displayTextureTier({ ...meta, display_width: null }, caps(16384)))
      .toEqual({ source: 'bake' })
  })

  it('picks the largest power-of-two tier the GPU can hold', () => {
    expect(displayTextureTier(meta, caps(16384))).toEqual({ source: 'display', width: 16384, height: 8192 })
    expect(displayTextureTier(meta, caps(8192))).toEqual({ source: 'display', width: 8192, height: 4096 })
    expect(displayTextureTier(meta, caps(4096))).toEqual({ source: 'display', width: 4096, height: 2048 })
  })

  it('caps phones at 4K and low-memory layouts at 2K', () => {
    expect(displayTextureTier(meta, caps(16384, false, false)))
      .toEqual({ source: 'display', width: 4096, height: 2048 })
    expect(displayTextureTier(meta, caps(16384, true)))
      .toEqual({ source: 'display', width: 2048, height: 1024 })
  })

  it('bakes when the device cannot hold even the smallest tier', () => {
    expect(displayTextureTier(meta, caps(1024))).toEqual({ source: 'bake' })
  })

  it('ignores malformed display dimensions', () => {
    expect(displayTextureTier({ ...meta, display_height: 4000 }, caps(16384)))
      .toEqual({ source: 'bake' })
  })
})
