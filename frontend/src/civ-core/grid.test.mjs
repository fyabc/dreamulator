// Regression fixtures for visibility, relief cost and the multi-source field.
import assert from 'node:assert/strict'
import { test } from 'vitest'
import geometry from '../../../src/dreamulator/map/cube_geometry.json' with { type: 'json' }
import {
  largestRemainder,
  decode, degrees, RAD, arc, traverse, workspace, route, sample, travelCost, waterIndexAt, refinePasses, edgeCost,
} from './grid.mjs'

test('shares integer capacity in stable order only inside the area roundoff bound', () => {
  const weights = [1, 1, 1, 1, 0]
  for (const noise of [-1, 0, 1]) {
    const rem = [0.42 + noise * 2 ** -37, 0.08, 0.08, 0.42, 0.99]
    assert.equal(largestRemainder(weights, rem, 5, 98259), 0)
    rem[0] = -1
    assert.equal(largestRemainder(weights, rem, 5, 98259), 3)
  }
  assert.equal(largestRemainder(weights, [0.42, 0.08, 0.08, 0.420001], 4, 98259), 3)
})

test('serializes chart midpoints consistently across trig implementations', () => {
  for (const shift of [-Number.EPSILON * 4, 0, Number.EPSILON * 4]) {
    assert.equal(degrees(153.826171875 * RAD + shift), 153.82617188)
    assert.equal(degrees(-153.826171875 * RAD + shift), -153.82617187)
  }
  assert.equal(degrees(153.826171874 * RAD), 153.82617187)
})

test('crosses the seam, respects lakes and ridges, and turns freely on dry terrain', () => {
  const g = {
    meta: {
      width: 128,
      height: 64,
      records: [
        [0, 'A', 0, -10, 1],
        [1, 'B', 0, 10, 1],
      ],
    },
    tile: Int32Array.from({ length: 32 }, (_, i) => i),
    pixels: new Uint8Array(128 * 64).fill(2),
    heights: Uint16Array.from({ length: 256 }, (_, i) => (i === 3 ? 6002 : i)),
    r: 1000000,
  }
  function set(x, y, z) {
    const i = Math.floor(64 + (x * 64) / 180),
      j = Math.floor(32 - (y * 64) / 180)
    g.pixels[((j >> 4) * 8 + (i >> 4)) * 256 + (j & 15) * 16 + (i & 15)] = z
  }
  const scan = (...args) => traverse(g, ...args.map((x) => x * RAD), true)
  set(-179, 1, 1)
  assert.equal(scan(174, 1, -174, 1), -2)
  assert.equal(scan(-174, 1, 174, 1), -2)
  set(0, 1, 0)
  assert.equal(scan(0, -5, 0, 8), -1)
  assert.equal(scan(-10, 1, 10, 1), -1)
  set(0, 79, 0)
  assert.equal(scan(-60, 70, 60, 70), -1)
  set(0, 79, 2)
  assert.equal(scan(-60, 70, 60, 70), 0)
  set(0, 1, 3)
  assert.equal(scan(-10, 1, 10, 1), 12000)
  assert.equal(scan(10, 1, -10, 1), 12000)

  // A direct arc is valid on flat ground. A tall ridge on that arc must
  // keep the alternative bend; removing a link must not create a shortcut.
  const xy = Float32Array.from([-6, 4, 0, 5, 6, 4], (x) => x * RAD)
  function distance(x, y, u, v) {
    return Math.round(arc(x, y, u, v) * g.r)
  }
  const link = distance(...xy.slice(0, 4))
  const t = {
    l: 1,
    g,
    n: 3,
    xy,
    adj: new Int32Array([1, -1, -1, 0, 2, -1, 1, -1, -1]),
    length: new Uint32Array([link, 0, 0, link, link, 0, link, 0, 0]),
  }
  const w = workspace(t.n, true)
  const cost = distance(-10 * RAD, RAD, xy[0], xy[1])
  const pts = [[[0, cost]], [[2, cost]]]
  const travel = () => route(t, w, pts, 0, 1, { terrain: true })
  const ridge = travel()
  assert(ridge.line.length > 2 && ridge.climb === 0)
  set(0, 1, 0)
  const around = travel()
  assert(around.water === 0 && around.line.length > 2)
  set(0, 1, 2)
  assert.equal(travel().line.length, 2)
  assert.equal(route(t, w, pts, 0, 1, { free: false }).line.length, 5)
  assert.equal(route(t, w, pts, 0, 1, { limit: 100 }), null)
  t.length[4] = t.length[6] = 0
  assert.equal(travel(), null)
  t.length[4] = t.length[6] = link
  w.solve(t, pts)
  assert.deepEqual([...w.owner], [0, 0, 1])
  assert.equal(travel().line.length, 2)
})

test('siting checks the native pixel even when the terrain pixel is dry', () => {
  const native = { width: 4, height: 2 }
  const g = {
    meta: { width: 32, height: 16, native }, tile: new Int32Array(2),
    heights: new Uint16Array([0, 1, 300]), pixels: new Uint8Array(256).fill(2),
    native: new Uint8Array([0b11100100, 0]),
  }
  assert.deepEqual([-135, -45, 45, 135].map(x => sample(g, x * RAD, 0.5)), [300, 0, 1, 1])
  assert.equal(waterIndexAt(native, Math.PI, -Math.PI / 2), 4)
  g.pixels.fill(0)
  assert.ok(sample(g, -135 * RAD, 0.5) < 2)
})

test('a long plateau costs more than a short pass with the same ascent across a cube seam', () => {
  const n = 64
  const cube = { frames: geometry.frames, width: n, height: n }
  const data = new Uint8Array(6 * n * n).fill(2)
  const grid = gravity => decode({ cube, width: 4*n, height: 2*n, parents: 0, vertices: 0,
    sides: 0, evidence: [data.length], top: 6500, radius: 6400, gravity }, new ArrayBuffer(4), data.buffer)
  const g = grid(9.81)
  const x = 35 * RAD, y = 0.35 * RAD, u = 55 * RAD
  const cost = (world = g) => travelCost(world, x, y, u, y)
  const at = lon => waterIndexAt(cube, lon * RAD, y)
  const flat = cost()
  assert.equal(flat, g.r * arc(x, y, u, y))
  data[at(43)] = 190
  const pass = cost()
  const rise = traverse(g, x, y, u, y, true)
  for (let lon = 40; lon <= 50; lon++) data[at(lon)] = 190
  assert.equal(traverse(g, x, y, u, y, true), rise)
  assert.ok(cost() > pass && pass > flat)
  assert.ok(Math.abs(cost() - travelCost(g, u, y, x, y)) < 1e-6)
  data[at(43)] = 255
  assert.equal(cost(), Infinity)
  assert.ok(Number.isFinite(cost(grid(5))))
  assert.ok(Number.isFinite(travelCost(g, x, y, u, y, false)))
  data[at(43)] = 1
  assert.equal(travelCost(g, x, y, u, y, false), Infinity)
})

test('adjacent triangles share a dry pass instead of crossing the summit', () => {
  const n = 64
  const cube = { frames: geometry.frames, width: n, height: n }
  const data = new Uint8Array(6 * n * n).fill(2)
  const g = decode({ cube, width: 4*n, height: 2*n, parents: 0, vertices: 0, sides: 0,
    evidence: [data.length], top: 6500, radius: 6400 }, new ArrayBuffer(4), data.buffer)
  // The shared side runs north/south along the prime meridian.
  Object.assign(g, {
    off: [0, 3, 6], parent: [0, 0, 0, 1, 1, 1],
    centers: [1, 0, -0.3, 1, 0, 0.3],
    vertices: [1, 0.2, 0, 1, -0.2, 0, 1, 0, -0.4, 1, 0, 0.4],
    ring: [0, 1, 2, 1, 0, 3],
  })
  const t = {
    g, l: 1, xy: [-0.1, 0.01, 0, 0, 0, 0, 0.1, 0.01],
    adj: new Int32Array(18).fill(-1), length: new Uint32Array(18), bends: new Map(),
  }
  t.adj[0] = 3
  t.adj[9] = 0
  t.length[0] = t.length[9] = 1280000
  data[waterIndexAt(cube, 0.01, 0.01)] = 255
  data[waterIndexAt(cube, 0.01, -0.01)] = 1
  assert.equal(edgeCost(t, 0), Infinity)
  refinePasses(t)
  assert.ok(Number.isFinite(edgeCost(t, 0)))
  assert.equal(edgeCost(t, 0), edgeCost(t, 9))
  assert.equal(t.bends.get(0), t.bends.get(9))
  assert.ok(t.bends.get(0).n > 0.01)
})

test('native routes follow the same faces as site samples, including rotated seams and poles', () => {
  const n = 64
  const cube = { frames: geometry.frames, width: n, height: n }
  const data = new Uint8Array(6 * n * n).fill(2)
  const g = decode({ cube, width: 4*n, height: 2*n, parents: 0, vertices: 0, sides: 0,
    evidence: [data.length], top: 6000, radius: 6400 }, new ArrayBuffer(4), data.buffer)
  for (const [x, y, u, v, a, b] of [
    [39, 2, 51, 2, 46, 2], [178, 1, -176, 1, -179, 1],
    [1, 38, 1, 65, 1, 48], [91, -38, 91, -65, 91, -48],
    [0, 80, 180, 80, 0, 88], [-40, 0.1, 120, 0.1, 70, 0.5],
  ]) {
    const k = waterIndexAt(cube, a*RAD, b*RAD)
    const scan = (marine = false) => traverse(g, x*RAD, y*RAD, u*RAD, v*RAD, true, marine)
    data.fill(2)
    assert.equal(scan(), 0)
    data[k] = 255
    assert.equal(scan(), 12000)
    data[k] = 1
    assert.equal(sample(g, a*RAD, b*RAD), 1)
    assert.equal(scan(), -2)
    assert.equal(traverse(g, u*RAD, v*RAD, x*RAD, y*RAD), -2)
    data.fill(0)
    assert.equal(scan(true), 0)
    data[k] = 2
    assert.ok(scan(true) < 0)
  }
})
