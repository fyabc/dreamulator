import { cityTerrain } from './cityTerrain'
import { inlaySite } from './cityPaving'
import { streetTreeSites } from './streetTrees'
import { cityWalkHeading } from '../explore/cityGround'
import { describe, expect, it } from 'vitest'
import type { CityPlan, CityPoint } from '../../api/city'
import {
  cityBatches,
  cityGroundBounds,
  cityGroundLayers,
  cityPlanBounds,
  cityWindowBounds,
  DEFAULT_CITY_LAYERS,
  drawCityPlan,
  fieldLayout,
  fitCityViewport,
  squareBounds,
} from './cityMapRenderer'

function plan(overrides: Partial<CityPlan> = {}): CityPlan {
  return {
    schema: 'city-plan-v1',
    version: 1,
    settlement_id: 'civ/settlement/050088',
    settlement: { id: 'civ/settlement/050088', name: null, tier: 'city' },
    planet: 'satellite_demo',
    world: 'demo',
    tile: {},
    anchor: { lat: 0, lon: 0 },
    hydrology: { rivers: [] },
    surroundings: { cell_m: 60, extent_m: 500, green: [], farmland: [] },
    recipe: { style: 'voronoi', seed: 42, city_radius_m: 400 },
    streets: { lines: [] },
    blocks: [{ id: 'block_0000', area_m2: 10000, polygon: [[-100, -50], [100, -50], [100, 50], [-100, 50]] }],
    parcels: [],
    buildings: [],
    bridges: [],
    villages: [],
    port: null,
    checks: {},
    ...overrides,
  }
}

describe('city map renderer geometry helpers', () => {
  it('fits block bounds with padding and square bounds', () => {
    const bounds = cityPlanBounds(plan())
    expect(bounds.minX).toBeLessThan(-100)
    expect(bounds.maxX).toBeGreaterThan(100)
    expect(bounds.minY).toBeLessThan(-50)
    expect(bounds.maxY).toBeGreaterThan(50)
    const square = squareBounds(bounds)
    expect(square.maxX - square.minX).toBeCloseTo(square.maxY - square.minY)
    const viewport = fitCityViewport(bounds, 400, 300, 20)
    expect(viewport.scale).toBeGreaterThan(0)
    expect(viewport.centerX).toBeCloseTo((bounds.minX + bounds.maxX) / 2)
  })

  it('falls back to streets or the city radius when blocks are missing', () => {
    const streetOnly = plan({
      blocks: [],
      streets: { lines: [{ class: 'main', width_m: 12, points: [[0, 0], [300, 0]] }] },
    })
    expect(cityPlanBounds(streetOnly).maxX).toBeGreaterThanOrEqual(300)
    const empty = plan({ blocks: [], streets: { lines: [] } })
    const fallback = cityPlanBounds(empty)
    expect(fallback.maxX).toBeGreaterThan(400)
  })
})

it('batches closed rings without losing the last feature or mixing layer styles', () => {
  const polygons = Array.from({ length: 65 }, (_, i): CityPoint[] => [
    [i, 0], [i + 1, 0], [i, 1],
  ])
  const city = plan({
    blocks: polygons.map((polygon, i) => ({ id: String(i), polygon, area_m2: 0.5 })),
    parcels: polygons.map((polygon, i) => ({
      id: String(i), polygon, area_m2: 0.5, use: 'residential',
    })),
    buildings: polygons.map((footprint, i) => ({
      id: String(i), footprint, height_m: 5, use: 'residential',
    })),
  })
  const calls: string[] = []
  let closed = 0
  const noop = () => undefined
  const ctx = {
    save: noop, restore: noop, fillRect: noop, translate: noop, scale: noop,
    moveTo: noop, lineTo: noop,
    beginPath() { closed = 0 },
    closePath() { closed++ },
    fill(rule: string) { calls.push(`${rule}:${closed}`) },
    stroke() { calls.push(`stroke:${closed}`) },
  } as unknown as CanvasRenderingContext2D
  drawCityPlan(ctx, city, { centerX: 0, centerY: 0, scale: 1 }, 100, 100, {
    ...DEFAULT_CITY_LAYERS, blockOutlines: true,
  })

  const batches = [32, 32, 1]
  const filledAndStroked = batches.flatMap(n => [`evenodd:${n}`, `stroke:${n}`])
  expect(calls).toEqual([
    ...batches.map(n => `evenodd:${n}`),
    ...filledAndStroked,
    ...filledAndStroked,
    ...batches.map(n => `stroke:${n}`),
  ])
})

it('covers the whole field apron without scaling to remote road exits and looks along the anchor street', () => {
  const city = plan({ streets: { lines: [
    { class: 'main', width_m: 14, points: [[0, 0], [0, 5], [0, 18000]] },
    { class: 'main', width_m: 14, points: [[0, 0], [80, 0]] },
    { class: 'main', width_m: 14, points: [[1, 0], [0, 120]] },
  ] } })
  expect(cityGroundBounds(city)).toEqual({ minX: -500, minY: -500, maxX: 500, maxY: 500 })
  expect(cityWalkHeading(city)).toBeCloseTo(Math.PI / 2)
  expect(cityWalkHeading(plan())).toBe(0)
})

it('keeps planning outlines in 2D but lays continuous stonework below streets in 3D', () => {
  const polygon: CityPoint[] = [[10, 10], [60, 10], [60, 30]]
  const city = plan({
    parcels: [{ id: 'p', use: 'plaza', area_m2: 500, polygon, block_id: 'block_0000' }],
    streets: { lines: [{ class: 'main', width_m: 14, points: [[0, 0], [50, 0]] }] },
  })
  expect(cityBatches(city)[1]).toMatchObject({ edgePx: 0.45 })
  const { detail } = cityGroundLayers(city)
  expect(detail[0]).toMatchObject({ paving: true, edgePx: 0, polygons: [{ exterior: polygon }] })
  expect(detail[1].layer).toBe('roads')
})

it('keeps the central inlay off a street that splits the plaza', () => {
  const mask = new Uint8ClampedArray(10 * 10 * 4)
  expect(inlaySite(mask, 10)[2]).toBe(0)
  for (let y = 0; y < 10; y++) {
    for (let x = 0; x < 10; x++) if (x !== 3) mask[4 * (10 * y + x) + 3] = 255
  }
  expect(inlaySite(mask, 10)).toEqual([7, 3, 6])
})

it('plants on built avenue edges only and leaves junctions, entrances, bridges and water clear', () => {
  const city = plan({
    parcels: [{ id: 'p', use: 'plaza', area_m2: 12000, polygon: [[0,-40],[150,-40],[150,40],[0,40]] }],
    streets: { lines: [
      { class: 'main', width_m: 14, points: [[0,0],[250,0]] },
      { class: 'street', width_m: 8, points: [[27,-50],[27,50]] },
    ] },
    buildings: [{ id: 'b', use: 'public', height_m: 6, footprint: [[40,12],[46,12],[46,24],[40,24]] }],
    bridges: [{ center: [72,0], angle_deg: 0, length_m: 12, width_m: 14 }],
    hydrology: { rivers: [{ points_m: [[102,-30],[102,30]], discharge_m3s: [10], width_m: [8,8], perennial: true }] },
  })
  const sites = streetTreeSites(city, cityBatches(city))
  expect(sites.length).toBeGreaterThan(4)
  expect(sites.every(([x,y]) => x <= 150 && Math.abs(y) > 9 && ![27,72,102].includes(x))).toBe(true)
  expect(sites.some(([x,y]) => x === 42 && y > 0)).toBe(false)
  const { base, detail } = cityGroundLayers(city)
  expect(streetTreeSites(city, [...base, ...detail])).toEqual(sites)
  city.streets.lines[0].rural_connector = true
  expect(streetTreeSites(city, cityBatches(city))).toEqual([])
})

it('reopens only park and ecological parcels before masking buildings, roads and water', () => {
  const polygon: CityPoint[] = [[0, 0], [40, 0], [40, 40]]
  const city = plan({
    parcels: ['plaza', 'green', 'ecological', 'port'].map(use => ({
      id: use, polygon, area_m2: 800, use,
    })),
    buildings: [{ id: 'house', footprint: polygon, use: 'public', height_m: 6 }],
    streets: { lines: [{ class: 'street', width_m: 8, points: [[0, 0], [40, 0]] }] },
    hydrology: { rivers: [], lakes: { polygons: [{ id: 'lake', area_m2: 800, exterior: polygon, holes: [] }] } },
  })
  const batches = cityBatches(city)
  const parks = batches.filter(b => 'polygons' in b && b.natural)
  expect(parks).toHaveLength(2)
  for (const layer of ['buildings', 'roads', 'water']) {
    expect(batches.findIndex(b => b.layer === layer)).toBeGreaterThan(batches.indexOf(parks[1]))
  }
})

it('keeps field direction independent of ring order and interior holes', () => {
  const exterior: CityPoint[] = [[-60, -20], [40, -20], [40, 0], [-60, 0]]
  const layout = fieldLayout({ exterior, holes: [[[-5, -8], [1, -8], [0, -2]]] })
  expect(layout).toEqual({ west: -60, east: 40, south: -20, north: 0, alongEast: true })
  expect(fieldLayout({ exterior: [...exterior].reverse() })).toEqual(layout)
  expect(fieldLayout({ exterior: exterior.map(([x, y]) => [y, x]) }).alongEast).toBe(false)
})

it('covers channel banks in lakes but leaves the channel open at shore crossings', () => {
  const lake = {
    id: 'basin', area_m2: 96,
    exterior: [[0, 0], [10, 0], [10, 10], [0, 10]] as CityPoint[],
    holes: [[[1, 1], [1, 3], [3, 3], [3, 1]]] as CityPoint[][],
  }
  const city = plan({
    hydrology: {
      rivers: [{ points_m: [[-10, 5], [20, 5]], width_m: [4, 4], discharge_m3s: [1, 1], perennial: true }],
      lakes: { polygons: [lake] },
    },
    bridges: [{ center: [-5, 5], width_m: 2, length_m: 6, angle_deg: 90 }],
  })
  const water = cityBatches(city).filter(b => b.layer === 'water')
  expect(water).toMatchObject([
    { extraPx: 1.4 }, { polygons: [lake] }, { extraPx: 0 },
  ])
  const [banks, basin, channel] = water
  if (!('lines' in banks && 'polygons' in basin && 'lines' in channel)) throw Error('Unexpected water passes')
  expect(banks.lines).toBe(channel.lines)
  expect(channel.color).toBe(basin.fill)
  const { base, detail } = cityGroundLayers(city)
  expect(base.map(b => b.layer)).toEqual(['landUse'])
  expect(detail.map(b => b.layer)).toEqual(['water', 'water', 'water', 'bridges'])
  expect(cityBatches(city, { ...DEFAULT_CITY_LAYERS, water: false }).some(b => b.layer === 'water')).toBe(false)
})

it('keeps the full source shore offset from the city without inking the cut', () => {
  const city = plan({
    anchor: { lat: 0, lon: 0, tile_x_m: -316.4, tile_y_m: 35.2 },
    tile: { view: { span_km: 6, lat: 0, lon: 0, radius_km: 6371 } },
    hydrology: { rivers: [], ocean: { polygons: [{
      id: 'coast', area_m2: 100, exterior: [[0, 0], [10, 0], [10, 10]], holes: [],
    }] } },
  })
  expect(cityWindowBounds(city)).toEqual({
    minX: -2683.6, maxX: 3316.4, minY: -3035.2, maxY: 2964.8,
  })
  expect(cityWindowBounds(plan())).toBeUndefined()
  expect(cityPlanBounds(city)).toEqual(cityPlanBounds(plan()))
  expect(cityGroundLayers(city).base.find(b => b.layer === 'water')).toMatchObject({
    edge: undefined, edgePx: 0,
  })
})

it('aligns a north-up regional band with the displaced anchor and honors water masks', () => {
  const city = plan({
    anchor: { lat: 0, lon: 0, tile_x_m: -80, tile_y_m: 20 },
    tile: { view: { span_km: 6, lat: 0, lon: 0, radius_km: 6371 } },
  })
  const band = {
    frame: { centerLat: 0, centerLon: 0, extentKmX: 6, extentKmY: 6, radiusKm: 6371,
      projection: 'azimuthal_equidistant' as const },
    levels: [{ width: 2, height: 2, left: -2, top: 0, tier: '90m' as const, step: .09,
      low: -5, quantum: 1, values: new Uint16Array(4), alpha: Uint8Array.of(255, 255, 255, 0),
      waterAt: (u: number, v: number) => u >= .5 ? 0 : v < .5 ? 1 : 2 }],
  }
  const plane = cityTerrain(city, band)!
  expect(plane.mesh.position.toArray()).toEqual([-10, -110, 0])
  const pixels = plane.mesh.material.map!.image.data
  expect([pixels[0], pixels[4], pixels[8], pixels[15]]).toEqual([255, 0, 255, 0])
  const scene = cityTerrain(city, band, { x: 40, y: 20 })!
  expect(scene.mesh.position.toArray()).toEqual([-50, 0, 130])
  expect(cityTerrain(plan(), band)).toBeUndefined()
  plane.dispose()
  scene.dispose()
})
