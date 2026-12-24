import { describe, expect, it } from 'vitest'
import { Ellipsoid } from 'cesium'
import type { CityBuilding, CityPlan } from '../../api/city'
import { makeBuildingChunk } from '../explore/exploreBuildings'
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
