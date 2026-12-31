import { zlibSync } from 'fflate'
import { landIncludingLakes, sitingDryLand } from './sitingMask'
import { landFraction } from './measurementLand'
import { describe, expect, it } from 'vitest'
import { arcPoints, decodePath, encodePath, measurePath, type Mode } from './measurement'

const point = (lon: number, lat: number) => ({ lon, lat })
const a = point(0, 0), b = point(90, 0), c = point(0, 90)
const measure = (points: typeof a[], mode: Mode = 'area', radius = 6371) =>
  measurePath({ points, mode }, radius)

describe('spherical measurements', () => {
  it.each([6371, 3390])('uses the radius of the body (%i km)', radius => {
    const side = Math.PI * radius / 2
    const open = measure([a, b], 'line', radius)
    expect(open.length).toBeCloseTo(side, 8)
    expect(open.segments[0].bearing).toBe(90)
    const triangle = measure([a, b, c], 'area', radius)
    expect(triangle.length).toBeCloseTo(3 * side, 8)
    expect(triangle.area).toBeCloseTo(side * radius, 5)
    expect(measure([c, b, a], 'area', radius).area).toEqual(triangle.area)
  })

  it('takes the short arc across the date line and bends towards the pole', () => {
    const arc = arcPoints(point(179, 0), point(-179, 0))
    expect(arc.every(p => Math.abs(p.lon) >= 179)).toBe(true)
    expect(measure(arc, 'drawing', 180 / Math.PI).length).toBeCloseTo(2, 9)
    expect(arcPoints(point(-50, 65), point(50, 65)).some(p => p.lat > 70)).toBe(true)
    const cap = [-135, -45, 45, 135].map(lon => point(lon, 85))
    const area = measure(cap).area
    expect(area).toBeGreaterThan(600000)
    expect(area).toBeLessThan(630000)
    expect(measure([...cap].reverse()).area).toBeCloseTo(area!, 5)
  })

  it('resolves small and concave contours', () => {
    const island = [a, point(.001, 0), point(.001, .001), point(0, .001)]
    expect(measure(island).area).toBeCloseTo(.012364, 5)
    const dent = point(.0005, .0005)
    expect(measure([...island.slice(0, 3), dent, island[3]]).area).toBeCloseTo(.009273, 5)
  })

  it('rejects ambiguous arcs, repeated vertices and crossing or overlapping borders', () => {
    expect(measure([a, point(180, 0)], 'line').error).toBe('antipodal')
    expect(measure([a, b, c, c]).error).toBe('duplicate')
    expect(measure([a, b, point(30, 0)]).area).toBeNull()
    expect(measure([a, point(10, 10), point(0, 10), point(10, 0)]).error).toBe('crossing')
    expect(measure([a, b, point(30, 0), c]).error).toBe('crossing')
    expect(measure([a, b, c, a, point(0, 20)]).error).toBe('crossing')
  })

  it('only restores complete paths within the same world, branch and body', () => {
    const path = { points: [a, b, c], mode: 'area' as const }
    const raw = encodePath(path, 'scope')
    expect(decodePath(raw, 'scope')).toEqual(path)
    expect(decodePath(raw, 'other')).toBeNull()
    expect(decodePath('[', 'scope')).toBeNull()
    expect(decodePath('["scope","line",[0,91],[0,0]]', 'scope')).toBeNull()
    expect(decodePath('["scope","area",[0,0],[0,1]]', 'scope')).toBeNull()
  })
})

describe('estimated land area', () => {
  const fraction = (points: typeof a[], dry: (lon: number, lat: number) => boolean) =>
    landFraction(measure(points).boundary!, dry)!

  it('weights high latitudes by spherical area and accepts either winding', () => {
    // In the octant exactly half of its area is north of 30°.
    const north = (_: number, lat: number) => lat > 30
    expect(fraction([a, b, c], north)).toBeCloseTo(.5, 2)
    expect(fraction([c, b, a], north)).toBeCloseTo(.5, 2)
    expect(fraction([a, b, c], (lon, lat) => lat >= 0 && lon >= 0 && lon <= 90)).toBe(1)
  })

  it('samples both sides of the date line without including the opposite hemisphere', () => {
    const bay = [point(179,-5), point(-179,-5), point(-179,5), point(179,5)]
    expect(fraction(bay, lon => lon > 0)).toBeCloseTo(.5, 2)
    expect(fraction(bay, lon => Math.abs(lon) < 178)).toBe(0)
    expect(fraction(bay, () => true)).toBe(1)
  })

  it('counts lakes and basins as geographic land without changing dry site selection', () => {
    // Each row contains land, ocean, lake and unresolved basin (two bits each).
    const source = {
      schema: 'siting-water-v1' as const, projection: 'equirectangular' as const, width: 4, height: 2,
      sha256: '', revision: null, stale: false, frames: null,
      zlib_base64: btoa(String.fromCharCode(...zlibSync(Uint8Array.of(228, 228)))),
    }
    const area = landIncludingLakes(source)!
    const site = sitingDryLand(source)!
    const longitudes = [-135, -45, 45, 135]
    expect(longitudes.map(lon => area(lon, 0))).toEqual([true, false, true, true])
    expect(longitudes.map(lon => site(lon, 0))).toEqual([true, false, false, false])
    expect(fraction([a, b, c], area)).toBe(1)
    expect(fraction([a, point(-90, 0), c], area)).toBe(0)
  })

  it('distinguishes polar caps, concave notches and tiny islands', () => {
    const cap = [-135, -45, 45, 135].map(lon => point(lon, -85))
    expect(fraction(cap, (_, lat) => lat <= -85)).toBe(1)
    const coast = [point(-2, -2), point(2,-2), point(2,2), point(1,2), point(1,0), point(-1,0), point(-1,2), point(-2,2)]
    expect(fraction(coast, (lon, lat) => Math.abs(lon) < 1 && lat > 0)).toBe(0)
    expect(fraction(coast, (lon, lat) => !(Math.abs(lon) < 1 && lat > -1))).toBeCloseTo(10 / 12, 2)
    const island = [a, point(.001,0), point(.001,.001), point(0,.001)]
    expect(fraction(island, lon => lon < .0005)).toBeCloseTo(.5, 2)
  })
})
