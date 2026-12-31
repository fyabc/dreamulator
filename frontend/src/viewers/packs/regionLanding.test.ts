import { zlibSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import type { SitingWater } from '../../api/settlements'
import { defaultRegionPlanet, regionPackWindow } from '../map/regionWindow'
import { regionLanding } from './regionLanding'

const frame = regionPackWindow({ lat: 0, lon: 0, spanKm: 120 }, 6371)
function example(width = 360, height = 181) {
  return { width, height, values: new Float32Array(width * height) }
}

describe('default regional landing', () => {
  it('respects explicit planets and never substitutes the first one for an unknown id', () => {
    const planets = ['a', 'b']
    expect(defaultRegionPlanet(planets, null)).toBe('a')
    expect(defaultRegionPlanet(planets, 'b')).toBe('b')
    expect(defaultRegionPlanet(planets, 'unknown')).toBeUndefined()
    expect(defaultRegionPlanet([], null)).toBeUndefined()
  })
  it('keeps a dry origin and respects a nonzero sea level', () => {
    const image = example()
    image.values[90 * 360 + 180] = 20
    expect(regionLanding(image, frame, false, 19)).toEqual({ lon: 0, lat: 0 })
    expect(regionLanding(image, frame, false, 20)).toBeNull()
  })
  it('chooses the closer island by great-circle distance even if planar distance is larger', () => {
    const image = example()
    image.values[90 * 360 + 260] = 50
    image.values[30 * 360 + 240] = 50
    const point = regionLanding(image, frame, false, 49)!
    expect(point.lat).toBeCloseTo(60)
    expect(point.lon).toBeCloseTo(60)
  })
  it('keeps a lone island at the longitude seam and handles pixel-centred imports', () => {
    const image = example(360, 180)
    image.values[90 * 360] = 50
    expect(regionLanding(image, frame, true, 49)).toEqual({ lat: -.5, lon: -179.5 })
    expect(regionLanding(image, frame, false, 49)?.lon).toBe(-180)
  })
  it('moves inland from a shore without going beyond a quarter of the span', () => {
    const image = example(3600, 1801)
    for (let y = 886; y <= 914; y++) image.values.fill(80, y*3600+1810, y*3600+1830)
    const point = regionLanding(image, frame, false, 40)!
    expect(point.lon).toBeGreaterThan(1.05)
    expect(point.lon).toBeLessThan(1.28)
  })
  it('avoids both lakes and unresolved basins when the terrain is above sea level', () => {
    const image = example()
    image.values[90 * 360 + 180] = 10
    image.values[90 * 360 + 181] = 10
    image.values[90 * 360 + 190] = 10
    const bytes = new Uint8Array(360 * 180 / 4)
    bytes[(90 * 360 + 180) / 4] = 2 | (3 << 2)
    const water: SitingWater = { projection: 'equirectangular', width: 360, height: 180, frames: null,
      schema: 'siting-water-v1', stale: false, sha256: '', revision: null,
      zlib_base64: btoa(String.fromCharCode(...zlibSync(bytes))) }
    expect(regionLanding(image, frame, false, 9, water)?.lon).toBe(10)
  })
})
