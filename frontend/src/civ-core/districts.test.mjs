import { expect, it } from 'vitest'
import geometry from '../../../src/dreamulator/map/cube_geometry.json' with { type: 'json' }
import { boundaries, clipCoast, localAccess, territory } from './districts.mjs'
import { decode, RAD, sample, travelCost, workspace } from './grid.mjs'

function cube(n = 16) {
  const pixels = new Uint8Array(6 * n * n)
  const spec = { frames: geometry.frames, width: n, height: n }
  const g = decode({ cube: spec, width: 4*n, height: 2*n, parents: 0, vertices: 0,
    sides: 0, evidence: [pixels.length], top: 6000, radius: 6400 }, new ArrayBuffer(4), pixels.buffer)
  g.area = [300000]
  g.parent = [0, 0, 0, 0]
  return g
}

function fan(g) {
  g.off = [0, 4]
  g.ring = [0, 1, 2, 3]
  g.centers = [1, 0, 0]
  g.vertices = [1,-0.1,-0.1, 1,-0.1,0.1, 1,0.1,0.1, 1,0.1,-0.1]
  return { g, n: 4, l: 1, z: [2, 2, 1, 2], length: new Uint32Array(12),
    adj: [3,-1,1, 0,-1,2, 1,-1,3, 2,-1,0] }
}

it('keeps a common side across an impassable pass and emits each frontier once', () => {
  const g = cube()
  g.pixels.fill(2)
  const t = fan(g)
  const { nodes, edges } = boundaries(t, [0, 1, 1, -1])
  const origin = nodes.findIndex(([x,y]) => x === 0 && y === 0)
  expect(edges).toHaveLength(3)
  expect(edges.every(([a, b]) => a === origin || b === origin)).toBe(true)
  expect(edges.filter(([, , a, b]) => a < 0 || b < 0)).toHaveLength(2)
})

it('requires a dry last mile and charges the walk from the receiving seat', () => {
  const g = cube()
  const t = fan(g)
  g.meta.radiusM = 3000000
  t.xy = [-0.05, -0.05, 0.15, -0.05, 0, 0, 0, 0]
  const sites = [{ node: 0, admin: true }, { node: 1 }]
  const check = (walk = 0, candidates = []) => {
    const owner = [0, 1, 0, 0], paths = []
    localAccess(t, sites, candidates, owner, [0, 1], [walk, 0], p => paths.push(p))
    expect(t.length.some(Boolean)).toBe(false)
    expect(paths.length).toBe(owner[1] === 0 ? 1 : 0)
    return paths[0]
  }
  // The lake blocks the middle pixel. Touching the other shore diagonally
  // is insufficient. Only the complete northern bank permits a transfer.
  g.pixels.fill(1)
  g.pixels.set([2,1,2], 8 * 16 + 7)
  g.pixels[7 * 16 + 8] = 2
  expect(check()).toBeUndefined()
  g.pixels.set([2,2,2], 7 * 16 + 7)
  const { line, cost } = check()
  expect(line.length).toBeGreaterThan(2)
  for (let i = 1; i < line.length; i++) {
    expect(travelCost(g, ...line[i-1], ...line[i], false)).toBeLessThan(Infinity)
  }
  expect(check(g.meta.radiusM - cost + 1)).toBeUndefined()
  expect(check(Infinity)).toBeUndefined()
  expect(check(0, [{ i: 0, k: 1 }])).toBeUndefined()
  sites[1].admin = true
  expect(check()).toBeUndefined()
})

it('shares a lake between banks without providing access to dry islands', () => {
  const g = cube()
  const w = workspace(5)
  w.owner.set([0,-1,-1,1,-1])
  const t = { g, n: 5, l: 1, z: [2,1,1,2,2], length: new Uint32Array(15),
    xy: [0,0, 0.1,0, 0.2,0, 0.3,0, 0.1,0.1], anchor: [8,9,10,11,64],
    adj: [1,-1,-1, 0,2,4, 1,3,-1, 2,-1,-1, 1,-1,-1] }
  g.parent.push(0)
  g.pixels.set([2,1,1,2], 8)
  g.pixels[64] = 2
  expect(territory(t,w,[{},{}]).isolated).toBe(1)
  expect([...w.owner]).toEqual([0,0,1,1,-1])
  expect(t.length.some(Boolean)).toBe(false)
})

it('uses the cost to the bank, crosses rotated cube seams and rejects diagonal-only access', () => {
  const g = cube()
  const t = { g, n: 3, l: 1, z: [2,2,2], xy: [], adj: Array(9).fill(-1), length: new Uint32Array(9),
    anchor: [8, 24, 4*256 + 15*16 + 8] }
  const w = workspace(t.n)
  const solve = () => {
    w.owner.set([-1,0,1])
    w.d.set([0,2000000,0])
    territory(t,w,[{},{}])
    return w.owner[0]
  }
  for (const p of t.anchor) g.pixels[p] = 2
  expect(solve()).toBe(1)
  g.pixels[t.anchor[2]] = 0
  expect(solve()).toBe(0)
  t.anchor[1]++
  g.pixels[24] = 0
  g.pixels[25] = 2
  expect(solve()).toBe(-1)
})

function largeIsland(withSeat) {
  const side = 256
  const face = side * side
  const grid = cube(side)
  grid.pixels.fill(2, 0, 3 * face)
  const farBank = 2 * face + 128 * side + 240
  const anchors = [128 * side, 128 * side + 1, farBank, withSeat ? farBank + 1 : 4 * face + 1000]
  grid.pixels[anchors[3]] = 2
  const terrain = { g: grid, n: 4, l: 1, z: [2, 2, 2, 2], anchor: anchors,
    adj: Array(12).fill(-1), length: new Uint32Array(12) }
  const work = workspace(terrain.n)
  work.owner.set([-1, -1, -1, 0])
  const reasons = territory(terrain, work, [{}])
  return { reasons, owners: [...work.owner] }
}

it('proves isolation across cube faces beyond the cost patch', () => {
  expect(largeIsland(false)).toEqual({
    reasons: { isolated: 3, unresolved: 0, no_seat: 0 }, owners: [-1, -1, -1, 0],
  })
})

it('keeps distant approaches unresolved but serves the bank near a faraway seat', () => {
  expect(largeIsland(true)).toEqual({
    reasons: { isolated: 0, unresolved: 2, no_seat: 0 }, owners: [-1, -1, 0, 0],
  })
})

it('clips ocean in the middle of a date-line arc but keeps lake crossings', () => {
  const g = cube()
  g.pixels.fill(2)
  const split = value => {
    g.pixels[2 * 256 + 8 * 16 + 8] = value
    const lines = []
    clipCoast(g, [170,-1], [-170,-1], (a,b) => lines.push([a,b]))
    return lines
  }
  expect(split(1)).toHaveLength(1)
  const arcs = split(0)
  expect(arcs).toHaveLength(2)
  for (const [x,y] of [arcs[0][1],arcs[1][0]]) expect(sample(g, x*RAD, y*RAD)).toBe(0)
})
