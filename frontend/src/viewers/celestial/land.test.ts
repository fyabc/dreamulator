import { describe, expect, it } from 'vitest'
import { landTint, softenLand } from './land'
import type { PaletteTables } from '../map/surfaceComposer'
import { shellHeights } from './clouds'

const tables: PaletteTables = {
  reflectance: {
    temperate_grassland: [.46, .47, .27], tropical_desert: [.74, .64, .46],
    tropical_rainforest: [.11, .24, .09], ice: [.88, .91, .94],
  },
  whittaker: {},
}

describe('mapped terrestrial bodies', () => {
  it('prefers the actual biome and uses climate only to fill missing colour', () => {
    expect(landTint('ice', tables, 30, 0)).toEqual(tables.reflectance.ice)
    expect(landTint('', tables, 26, 5)[0]).toBeGreaterThan(landTint('', tables, 26, 2500)[0])
    expect(landTint('', tables, NaN, 0)).toEqual(tables.reflectance.temperate_grassland)
  })
  it('blends across the date line without bleeding sea pixels into land', () => {
    const field = new Float32Array([1,0,0, 0,0,1, 0,1,0])
    softenLand(field, 3, 1, new Uint8Array([1,0,1]))
    expect(field[0]).toBeCloseTo(2 / 3)
    expect(field[1]).toBeCloseTo(1 / 3)
    expect(field[2]).toBe(0)
    expect(field[5]).toBe(0)
  })
  it('uses the atlas heights and actual planet radius', () => {
    expect(shellHeights({ low_km: 3, cirrus_km: 12 }, 6000)).toEqual({ x: .0005, y: .002 })
  })

  it('uses the projected footprint at high latitudes and never wraps north to south', () => {
    const width = 16, height = 8, n = width * height
    const field = new Float32Array(3 * n)
    for (let i = 0; i < n; i += width) field[3 * i] = 1
    const iceCover = new Float32Array(n)
    iceCover.fill(1, 0, width)
    softenLand(field, width, height, new Uint8Array(n).fill(1), { iceCover, cellCount: 100 })
    expect(field[6]).toBeGreaterThan(0)
    expect(field[3 * (width * 4 + 2)]).toBe(0)
    expect(iceCover[width]).toBeCloseTo(0.25)
    expect(iceCover[n - 1]).toBe(0)
  })
})
