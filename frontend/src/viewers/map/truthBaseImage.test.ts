import { describe, expect, it } from 'vitest'
import { bakeTerrainPicture, downsampleRaster, truthTierWidth } from './truthBaseImage'

describe('truthBaseImage', () => {
  it('picks the largest tier the GPU can hold', () => {
    expect(truthTierWidth(8192, 16384)).toBe(8192)
    expect(truthTierWidth(8192, 4096)).toBe(4096)
    expect(truthTierWidth(4096, 16384)).toBe(4096)
  })

  it('box-averages elevation on downsample', () => {
    const data = new Float32Array([0, 0.5, 1, 1, 0.5, 1, 0, 0])
    const out = downsampleRaster({ data, width: 4, height: 2, minM: -100, maxM: 100 }, 2)
    expect(out.width).toBe(2)
    expect(out.height).toBe(1)
    expect(out.data[0]).toBeCloseTo(0.5)
    expect(out.data[1]).toBeCloseTo(0.5)
  })

  it('marks only coastal land pixels dark and keeps interior land coloured', () => {
    // 6x6 raster: ocean everywhere except a 4x4 land block in the middle
    const width = 6
    const height = 6
    const data = new Float32Array(width * height).fill(0.1) // -80 m (ocean)
    for (let y = 1; y <= 4; y++) {
      for (let x = 1; x <= 4; x++) data[y * width + x] = 0.8 // +60 m (land)
    }
    const rgba = bakeTerrainPicture({ data, width, height, minM: -100, maxM: 100 }, 0)
    // Interior land pixel (x=2, y=2 -> output row height-1-2 = 3) must NOT be coastline [20, 20, 20]
    const interior = ((height - 1 - 2) * width + 2) * 4
    expect([rgba[interior], rgba[interior + 1], rgba[interior + 2]]).not.toEqual([20, 20, 20])
    expect(rgba[interior + 1]).toBeGreaterThan(80)
    // Coastal land pixel (x=1, y=2 -> output row 3) MUST be coastline [20, 20, 20]
    const coast = ((height - 1 - 2) * width + 1) * 4
    expect([rgba[coast], rgba[coast + 1], rgba[coast + 2]]).toEqual([20, 20, 20])
  })
})
