import { describe, expect, it, vi } from 'vitest'
import { createProjection, paintRows } from './projection'
import { projections, type Kind } from './types'
import { imageSize, worldImage } from './source'

function frame(kind: Kind, lon = 0, lat = 0, width = 1024) {
  return createProjection({ kind, lon, lat, grid: false }, width)
}

describe('map projection sampling', () => {
  it.each(projections)('matches D3 at the equator, poles and across the seam for %s', kind => {
    for (const lat of [-90, -37, 0, 61, 90]) {
      const f = frame(kind, 179, lat)
      for (const fy of [.01, .25, .5, .75, .99]) {
        const y = fy * f.height
        for (const fx of [.03, .42, .5, .57, .98]) {
          const x = f.width * fx
          if (kind === 'orthographic' && Math.hypot(fx - .5, fy - .5) >= .5) continue
          const ref = f.projection.invert!([x, y])!
          const row = f.row(y)
          const sample = kind === 'orthographic' ? f.hemisphere(x, y)
            : { lon: 179 + (x - 512) * row.delta, lat: row.lat }
          if (Math.abs(ref[1]) < 89.999) {
            expect((sample.lon - ref[0] + 540) % 360 - 180).toBeCloseTo(0, 7)
          }
          expect(sample.lat).toBeCloseTo(ref[1], 5)
        }
      }
    }
  })

  it('uses the square Mercator extent and a full 2:1 geographic raster', () => {
    const m = frame('mercator')
    expect(m.height).toBe(1024)
    expect(m.row(0).lat).toBeCloseTo(85.05113, 5)
    expect(m.row(1024).lat).toBeCloseTo(-85.05113, 5)
    expect(frame('plateCarree').height).toBe(512)
  })

  it('wraps at the dateline, blending only visible colors, including across strip boundaries', () => {
    const source = { width: 4, height: 2, data: new Uint8ClampedArray(32) }
    source.data.set([255, 0, 0, 255], 16)
    source.data.set([0, 0, 255, 0], 28)
    const target = { width: 4, height: 1, data: new Uint8ClampedArray(16) }
    paintRows(frame('plateCarree', -45, 0, 4), source, 1, target)
    expect([...target.data.slice(0, 4)]).toEqual([255, 0, 0, 128])
    expect([...target.data.slice(8)]).toEqual(Array(8).fill(0))
  })

  it.each(['orthographic', 'equalEarth'] as const)('leaves %s corners transparent', kind => {
    const source = { width: 2, height: 1, data: new Uint8ClampedArray(8).fill(255) }
    const target = { width: 1024, height: 1, data: new Uint8ClampedArray(4096) }
    paintRows(frame(kind), source, 0, target)
    expect(target.data[3]).toBe(0)
    expect(target.data[512 * 4 + 3]).toBe(255)
  })
})

describe('source header validation', () => {
  it('rejects truncated files and invalid JPEG segment lengths before decode', () => {
    expect(imageSize(new DataView(new ArrayBuffer(5)))).toBeNull()
    const bytes = new Uint8Array(32)
    bytes.set([255, 216, 255, 224, 0, 0])
    expect(imageSize(new DataView(bytes.buffer))).toBeNull()
  })

  it('reads WebP extended dimensions as little-endian 24-bit integers plus one', () => {
    const bytes = new Uint8Array(30)
    bytes.set(new TextEncoder().encode('RIFF....WEBPVP8X'))
    bytes.set([255, 31, 0, 255, 15, 0], 24)
    expect(imageSize(new DataView(bytes.buffer))).toEqual([8192, 4096])
  })
})

describe('world base layers', () => {
  it('converts the south-first satellite readback to north-first once', async () => {
    const data = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255])
    const raster = await worldImage({ kind: 'satellite', image: { width: 1, height: 2, data } }, 1)
    expect([...raster.data]).toEqual([4, 5, 6, 255, 1, 2, 3, 255])
  })

  it('keeps the north-first elevation order and uses the selected world sea level', async () => {
    const decoder = await import('../packs/elevationRaster')
    const decode = vi.spyOn(decoder, 'readElevationPng').mockResolvedValue({
      width: 4, height: 2, depth: 16, values: new Float32Array([1, 1, 1, 1, 0.75, 0.5, 0.25, 0]),
    })
    try {
      const terrain = { blob: new Blob(), minM: -100, maxM: 300, seaLevelM: 200 }
      const mask = await worldImage({ ...terrain, kind: 'landsea' }, 4)
      expect([...mask.data.slice(0, 16)]).toEqual(Array(16).fill(255))
      expect([...mask.data.slice(16)]).toEqual(Array(16).fill(0))
      const surface = await worldImage({ ...terrain, kind: 'terrain' }, 4)
      expect(surface.data[31]).toBe(255)
      expect(surface.data.slice(0, 4)).not.toEqual(surface.data.slice(28))
      expect(decode).toHaveBeenCalledWith(terrain.blob, 0, 1)
    } finally {
      decode.mockRestore()
    }
  })
})
