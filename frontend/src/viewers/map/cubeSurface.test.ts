import { describe, expect, it } from 'vitest'
import geometry from '../../../../src/dreamulator/map/cube_geometry.json' with { type: 'json' }
import { composeSurface, surfaceOptics } from './surfaceComposer'
import { freezingLevelM, surfaceFaces, surfacePalette } from './cubeSurface'
import type { CVTMesh } from './types'

describe('native satellite surface', () => {
  it('matches the raster ocean and bare rock and leaves snow out of the height ramp', () => {
    const heights = [-4500, -800, -95, 0, 5, 3000, 4200]
    const n = heights.length
    const baseM = Float32Array.from(heights)
    const biomeRgb = Float32Array.from({ length: 3*n }, (_,i) => [.13,.57,.37][i%3])
    const picture = composeSurface({ width: n, height: 1, baseM, finalM: baseM, biomeRgb, seaLevelM: 0,
      iceBlend: surfaceOptics.iceBlend, landMask: new Uint8Array(n), lake: new Uint8Array(n), iceM: new Float32Array(n) })
    const table = surfacePalette(-5000,1,0).image.data
    expect(table.slice(4*11600,4*11600+4)).toEqual(table.slice(4*9200,4*9200+4))
    heights.forEach((m,i) => {
      const j = 4*(5000+m)
      for (let c = 0; c < 3; c++) {
        const composed = table[j+c] + table[j+3]*biomeRgb[3*i+c]
        expect(Math.abs(Math.round(composed)-picture[4*i+c])).toBeLessThanOrEqual(1)
      }
    })
  })

  it('uses the warmest month and local relief, even for high tundra', () => {
    expect(freezingLevelM(5000, 5, 1000)).toBeCloseTo(6000)
    expect(freezingLevelM(5000, -5, 1000)).toBeCloseTo(4000)
    expect(freezingLevelM(5000, 5, 0)).toBeLessThan(6000)
    const mesh = {
      grid: { face_size: 2, frames: geometry.frames },
      cells: Array.from({ length: 24 }, (_, id) => ({
        id, elevation: 5200, biome: 'ice', temperature_hottest_month_C: 5, precipitation_mm: 1000,
      })),
    } as unknown as CVTMesh
    const tex = surfaceFaces(mesh,200,{ reflectance: { ice:[1,1,1], tundra:[.2,.4,.6] }, whittaker:{} }).tex
    const bytes = tex.image.data as unknown as Uint8Array
    expect(Array.from(bytes.slice(20,24))).toEqual([51,102,153,0])
    expect(Array.from(bytes.slice(404,408))).toEqual([255,0,180,255])
  })

  it('blends land colours over cube edges while preserving the original classes', () => {
    const mesh = {
      grid: { face_size: 8, frames: geometry.frames },
      cells: Array.from({ length: 384 }, (_, id) => ({
        id, elevation: 50, biome: id < 64 ? 'forest' : 'desert',
      })),
    } as unknown as CVTMesh
    const tex = surfaceFaces(mesh,0,{ reflectance: { forest:[0,1,0], desert:[1,0,0] }, whittaker:{} }).tex
    const bytes = tex.image.data as unknown as Uint8Array
    expect(bytes[4*41]).toBeGreaterThan(0)
    expect(bytes[4*41]).toBeLessThan(bytes[4*40])
    expect(bytes[4*44]).toBe(0)
    expect(mesh.cells[24].biome).toBe('forest')
  })

  it('keeps dry reflectance, ice thickness and lake coverage separate at the coastline', () => {
    const mesh = {
      grid: { face_size: 2, frames: geometry.frames },
      cells: Array.from({ length: 24 }, (_, id) => ({
        id, elevation: id === 1 ? -20 : 10, biome: 'forest', is_lake: id === 2,
        ice_thickness_m: id === 0 ? 50 : 0,
      })),
    } as unknown as CVTMesh
    const surface = surfaceFaces(mesh,0,{ reflectance: { forest: [.2,.4,.6] }, whittaker: {} })
    const image = surface.tex.image
    expect([image.width,image.height,image.depth]).toEqual([4,4,12])
    const pixels = image.data as unknown as Uint8Array
    const rgba = (face: number, x: number, y: number) => {
      const off = ((face*4+y)*4+x)*4
      return Array.from(pixels.subarray(off,off+4))
    }
    expect(rgba(0,1,1)).toEqual([51,102,153,255])
    expect(rgba(0,2,1)).toEqual([0,0,0,0])
    expect(rgba(6,2,1)).toEqual([0,0,0,0])
    expect(rgba(6,1,2)).toEqual([0,255,0,0])
    expect(rgba(6,2,2)).toEqual([255,0,0,0])
    expect(rgba(0,0,0)).toEqual([51,102,153,85])
    expect(() => surfaceFaces({ ...mesh, cells: [] },0,{ reflectance: {}, whittaker: {} })).toThrow()
  })
})
