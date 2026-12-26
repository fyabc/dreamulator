import { describe, expect, it } from 'vitest'
import { Ellipsoid } from 'cesium'
import type { CityBuilding, CityPlan } from '../../api/city'
import { makeBuildingChunk } from '../explore/exploreBuildings'
import { nearbyCanopies, packCanopies } from './cityCanopies'
import { BUILDING_SHELLS, buildingBatches, describeBuildings } from './cityBuildings'

const house: CityBuilding = {
  id: 'house', use: 'residential', stories: 2, height_m: 6.4,
  footprint: [[-8, -4], [8, -4], [8, 4], [-8, 4]],
}

function plan(...buildings: CityBuilding[]): CityPlan {
  return {
    schema: 'city-plan-v1', version: 1, settlement_id: 'city',
    settlement: { id: 'city', tier: 'city' }, world: 'demo', planet: 'p',
    tile: {}, anchor: { lat: 0, lon: 0, elevation_m: 33 }, recipe: { seed: 3 },
    hydrology: { rivers: [] }, surroundings: { cell_m: 60, extent_m: 100, green: [], farmland: [] },
    streets: { lines: [{ class: 'main', width_m: 12, points: [[-300, 10], [300, 10]] }] },
    buildings, blocks: [], parcels: [], villages: [], bridges: [], port: null, checks: {},
  }
}

describe('shared building appearance', () => {
  it('keeps geometry, entrances and facade variants stable across views and plan order', () => {
    const depot = { ...house, id: 'depot', use: 'warehouse' }
    const [a, b] = describeBuildings(plan(house, depot), 'plan')
    const [c, d] = describeBuildings(plan(depot, house), 'explorer')
    expect(d).toEqual({ ...a, wallColor: d.wallColor, roofColor: d.roofColor })
    expect(a.wallColor).not.toEqual(d.wallColor)
    expect(a.layout.slice(0, 3)).toEqual([5, 3, 2])
    expect(Math.floor(a.layout[3] / 4) % 4).toBe(2)
    expect(c.layout).toEqual(b.layout)
    expect(c.layout[3] % 4).toBe(3)
    expect(b.roof).toBe('shed')
    expect(b.baseElevation).toBe(33)
  })

  it('keeps the original street corners of a skewed, almost square footprint in both renderers', () => {
    const footprint: CityBuilding['footprint'] = [[8, 0], [-2, .5], [-.2, 11.8], [9.6, 10.2]]
    const input = plan({ ...house, footprint })
    const [pose] = describeBuildings(input, 'plan')
    expect(pose.corners).toEqual(expect.arrayContaining(footprint))
    const globe = describeBuildings(input, 'explorer')
    const instance = makeBuildingChunk([0], globe, new Float64Array(10), undefined, Ellipsoid.WGS84)
    const positions = instance.geometry.attributes.position!.values
    const shell = BUILDING_SHELLS[pose.roof]
    for (let i = 0; i < 4; i++) {
      const offset = 3 * shell.faces.findIndex(face => face[2] === i)
      expect(positions[offset + 1] + pose.cx).toBeCloseTo(pose.corners[i][0])
      expect(positions[offset + 2] + pose.cy).toBeCloseTo(pose.corners[i][1])
    }
  })

  it('retains triangular lots and clips small ears without expanding the footprint', () => {
    const [tri, clipped] = describeBuildings(plan(
      { ...house, footprint: [[0, 0], [6, 0], [0, 8], [0, 0]] },
      { ...house, footprint: [[0, 0], [10, 0], [10, 10], [0, 10], [-.1, 5]] },
    ), 'plan')
    expect(tri.corners).toEqual([[3, 4], [0, 8], [0, 0], [6, 0]])
    expect(tri.roof).toBe('flat')
    expect(clipped.corners).toEqual([[0, 0], [10, 0], [10, 10], [0, 10]])
  })

  it('only projects over the available setback and aligns with the north door, including even bay counts', () => {
    const input = plan({ ...house, footprint: [[-6, -4], [6, -4], [6, 4], [-6, 4]] })
    expect(nearbyCanopies(describeBuildings(input, 'plan'))(0, 0, 0)).toEqual([])
    input.streets.lines[0].width_m = 10.4
    const poses = describeBuildings(input, 'plan')
    const batch = nearbyCanopies(poses)(0, 0, 0)!
    expect(batch).toHaveLength(1)
    const item = batch[0]
    expect(item.east).toBeCloseTo(-1.5)
    expect(item.north).toBeCloseTo(3.96)
    expect(item.z).toBeCloseTo(.9 * 3.2)
    const { positions, indices } = packCanopies(batch, () => (e, n, z) => [e, n, z])
    expect(indices.length).toBe(30)
    const ys = positions.filter((_, i) => i % 3 === 1)
    expect(Math.min(...ys)).toBeLessThan(4)
    expect(Math.max(...ys)).toBeCloseTo(4.66)
    input.streets.lines = []
    expect(nearbyCanopies(describeBuildings(input, 'plan'))(0, 0, 0)).toEqual([])
  })

  it('reuses the nearby batch until movement or new terrain and omits steep uphill entrances', () => {
    const input = plan(house)
    input.streets.lines[0].width_m = 6
    const query = nearbyCanopies(describeBuildings(input, 'explorer'))
    const flat = new Float32Array(5).fill(900)
    expect(query(0, 0, 0, flat)).toEqual([])
    expect(query(0, 0, 900, flat)).toHaveLength(1)
    expect(query(15, 0, 900, flat)).toBeUndefined()
    expect(query(15, 0, 900, new Float32Array([900, 900, 900, 902, 902]))).toEqual([])
    expect(query(15, 0, 900, flat)).toHaveLength(1)
    expect(query(1000, 0, 900, flat)).toEqual([])
  })

  it('skips broken footprints and keeps each valid index in exactly one neighbourhood', () => {
    const buildings = describeBuildings(plan(
      { ...house, footprint: [] }, house, { ...house, id: 'tower', stories: 12, height_m: 42 },
    ), 'plan')
    expect(buildings).toHaveLength(2)
    expect(buildings[1].roof).toBe('flat')
    buildings[1].cx = -1
    expect([...buildingBatches(buildings, 768)]).toEqual([[0], [1]])
  })

  it('uses only outward-facing triangles with consistent face codes, regardless of floor count', () => {
    for (const shell of Object.values(BUILDING_SHELLS)) {
      const { indices, positions, faces } = shell
      expect(indices.length / 3).toBeLessThanOrEqual(14)
      for (let i = 0; i < indices.length; i += 3) {
        const triangle = indices.slice(i, i + 3)
        const [a, b, c] = triangle.map(j => positions[j])
        const [x, y, z] = b.map((v, j) => v - a[j])
        const [u, v, w] = c.map((value, j) => value - a[j])
        const normal = [y * w - z * v, z * u - x * w, x * v - y * u]
        expect(normal[0] * a[0] + normal[1] * a[1] + normal[2] * (a[2] - 0.5)).toBeGreaterThan(0)
        expect(new Set(triangle.map(j => faces[j][2])).size).toBe(1)
      }
    }
  })

  it('keeps the eaves at the planned height above the centre and the base at the lowest sample', () => {
    const poses = describeBuildings(plan(house), 'explorer')
    const instance = makeBuildingChunk([0], poses, new Float64Array(10),
      new Float32Array([30, 29, 28, 31, 32]), Ellipsoid.WGS84)
    const { position, aCityFace } = instance.geometry.attributes as unknown as Record<string, { values: Float64Array }>
    // At longitude and latitude zero the local up axis is ECEF +X.
    expect(position.values[0] - Ellipsoid.WGS84.radii.x).toBeCloseTo(28)
    expect(position.values[6] - Ellipsoid.WGS84.radii.x).toBeCloseTo(36.4)
    expect(aCityFace.values[1]).toBeCloseTo(-2 / house.height_m)
    expect(aCityFace.values[3]).toBeCloseTo(-1 / 3.2)
  })
})

it('keeps a civic landmark inside its podium and reuses the same elevation in both views', () => {
  const footprint: CityBuilding['footprint'] = [[-9,-6],[9,-6],[9,6],[-9,6]]
  const hall = { ...house, id: 'hall', footprint, use: 'public' }
  const buildings = Array.from({ length: 200 }, (_, i) => ({ ...house, id: String(i) }))
  const input = plan(hall, ...buildings)
  const a = describeBuildings(input, 'explorer')
  const b = describeBuildings(plan(...buildings, hall), 'plan')
  const parts = a.filter(p => p.above)
  expect(parts.length).toBeGreaterThan(3)
  expect(a[0].landmark).toBe('clock')
  expect(parts.map(p => p.corners)).toEqual(b.filter(p => p.above).map(p => p.corners))
  expect(parts.some(p => p.roof === 'spire')).toBe(true)
  const dial = parts.find(p => Math.floor(p.layout[3] / 4096) === 2)!
  expect(dial.layout[0] / dial.layout[2]).toBeCloseTo(dial.length / dial.height)
  expect(dial.layout[1] / dial.layout[2]).toBeCloseTo(dial.width / dial.height)
  let z = hall.height_m
  for (const part of parts) {
    expect(part.above?.podium).toBe(0)
    expect(part.above?.offset).toBeCloseTo(z)
    for (const [x,y] of part.corners) {
      expect(Math.abs(x)).toBeLessThan(9)
      expect(Math.abs(y)).toBeLessThan(6)
    }
    z += part.height
  }
  const heights = new Float32Array(a.length * 5)
  heights.set([75, 72, 74, 75, 76])
  const tower = makeBuildingChunk([201], a, new Float64Array(a.length * 10), heights, Ellipsoid.WGS84)
  const { position } = tower.geometry.attributes as unknown as Record<string, { values: Float64Array }>
  expect(position.values[0] - Ellipsoid.WGS84.radii.x).toBeCloseTo(75 + hall.height_m)
  expect(hall.height_m).toBe(house.height_m)
  expect(describeBuildings(plan(hall), 'plan')).toHaveLength(1)
  const office = describeBuildings(plan({ ...hall, use: 'commercial' }, ...buildings), 'plan')
  expect(office[0].landmark).toBe('office')
  expect(office.some(p => p.roof === 'spire')).toBe(false)
})
