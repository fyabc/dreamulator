import { expect, it } from 'vitest'
import { drySite, RAD, traverse } from './grid.mjs'
import { backbone, islandService } from './network.mjs'
import { flatWater, shipping, seaTurns } from './shipping.mjs'
import { traffic } from './traffic.mjs'

const port = (lon, lat) => ({ id: String(lon), lon, lat, ocean: true, major: true, population: 100 })
function sea() {
  const g = {
    meta: { width: 128, height: 64, parents: 8192, radiusM: 300000 },
    tile: Int32Array.from({ length: 32 }, (_, i) => i),
    pixels: new Uint8Array(8192),
    heights: [0, 1, 2],
    r: 1000000,
  }
  function set(x, y, code) {
    g.pixels[((y >> 4) * 8 + (x >> 4)) * 256 + (y & 15) * 16 + (x & 15)] = code
  }
  return { g, set }
}

it('checks the actual source pixel before allocating an otherwise dry site', () => {
  const { g, set } = sea()
  g.meta.sourceLand = { width: 4, height: 2, tolerance: 32 * Number.EPSILON }
  g.sourceLand = Uint8Array.of(0b10010001)
  set(0, 16, 2)
  set(127, 16, 2)
  set(0, 48, 2)
  set(127, 48, 2)
  expect(drySite(g, -179 * RAD, 45 * RAD)).toBe(true)
  expect(drySite(g, 179 * RAD, 45 * RAD)).toBe(false)
  expect(drySite(g, 179 * RAD, -45 * RAD)).toBe(true)
  set(127, 48, 1)
  expect(drySite(g, 179 * RAD, -45 * RAD)).toBe(false)
})

it('crosses exact pixel corners together and still detects a real coastal sliver', () => {
  const { g, set } = sea()
  const point = (x, y) => [(x - 64) * Math.PI / 64, (32 - y) * Math.PI / 64]
  for (const x of [64, 128]) {
    set(x % 128, 31, 1)
    set(x - 1, 32, 2)
    const a = point(x - 0.5, 31.5)
    for (const offset of [-1e-14, 0, 1e-14, -1e-7, 1e-7]) {
      const b = point((x + 0.5) % 128, 32.5 + offset)
      expect(flatWater(g, a, b)).toBe(Math.abs(offset) < 1e-10)
      expect(flatWater(g, b, a)).toBe(Math.abs(offset) < 1e-10)
    }
  }
})

it('rounds the shorter leg, wrapping the date line and shrinking turns around land and lakes', () => {
  const { g, set } = sea()
  const points = [[-45,0],[0,0],[0,-45]]
  expect(seaTurns(g, points)).toEqual([[1,490,490]])
  expect(seaTurns(g, [[135,0],[-180,0],[-180,-45]])).toEqual([[1,490,490]])
  expect(seaTurns(g, [[-45,0],[0,0],[90,0]])).toEqual([])
  // The midpoint of the full turn lies inside this pixel. The adjacent
  // straight segments are unobstructed.
  for (const code of [1,2]) {
    set(62,33,code)
    expect(seaTurns(g, points)).toEqual([[1,245,245]])
  }
})

it('charts only ocean arcs, detours around lakes and headlands and respects the longitude cut', () => {
  const { g, set } = sea()
  const ports = [port(-10, 1), port(10, 1), { ...port(0, 5), ocean: false }]
  for (let y = 30; y < 34; y++) set(64, y, y < 32 ? 1 : 2)
  const { layer } = shipping(g, ports, backbone)
  expect(layer.ports).toBe(2)
  expect(layer.routes).toHaveLength(1)
  const route = layer.routes[0]
  expect(route.length_km).toBeGreaterThan(340)
  for (let j = 1; j < route.path.length; j++) {
    const p = layer.nodes[route.path[j - 1]],
      q = layer.nodes[route.path[j]]
    expect(traverse(g, ...p.map((v) => v * RAD), ...q.map((v) => v * RAD), false, true)).toBe(0)
  }
  expect(shipping(g, ports, backbone).layer).toEqual(layer)
  const seam = shipping(g, [port(-178, 1), port(178, 1)], backbone)
  expect(seam.layer.routes[0].length_km).toBeLessThan(100)
  g.pixels.fill(1)
  expect(shipping(g, ports, backbone).layer.routes).toEqual([])
})

it('limits offshore crossings to hubs and never jumps between disconnected seas', () => {
  const { g, set } = sea()
  const ports = [port(-40, 1), port(40, 1)]
  expect(shipping(g, ports, backbone).layer.routes[0].rank).toBe(2)
  expect(
    shipping(
      g,
      ports.map((p) => ({ ...p, major: false })),
      backbone,
    ).links,
  ).toEqual([])
  for (let y = 0; y < 64; y++) {
    set(0, y, 2)
    set(64, y, 2)
  }
  expect(shipping(g, ports, backbone).links).toEqual([])
})

it('assigns only unprotected single-seat islands within one crossing of a larger landmass', () => {
  const sites = Array.from({ length: 6 }, (_, node) => ({ node, admin: node === 4 }))
  const w = { owner: [0, 1, 2, 3, 4, 5], d: [0, 2, 3, 0, 0, 0] }
  const links = [{ i: 0, k: 1 }]
  const trips = [
    [1, 2, 10, 0],
    [2, 3, 1, 0],
    [1, 4, 1, 0],
    [0, 5, 1, 2],
    [0, 3, 20, 0],
    [0, 3, 8, 1, 16],
  ].map(([i, k, cost, rank, metres = cost]) => ({ i, k, cost, rank, metres }))
  const result = islandService(sites, links, trips, w, w.owner, 15)
  expect([...result.keys()]).toEqual([2])
  expect(result.get(2).host).toBe(1)
})

it('counts a remote destination once and charges its approach road within the origin budget', () => {
  const sites = [100, 0, 0, 100].map((population) => ({ population }))
  const load = traffic(
    sites,
    [
      { i: 0, k: 1, cost: 10 },
      { i: 0, k: 2, cost: 10 },
      { i: 1, k: 3, cost: 400, rank: 2 },
      { i: 2, k: 3, cost: 500, rank: 2 },
    ],
    100,
  )
  expect(load[0]).toBeCloseTo(100)
  expect(load[2]).toBeCloseTo(100)
  expect(load[1]).toBe(0)
  expect(load[3]).toBe(0)
})
