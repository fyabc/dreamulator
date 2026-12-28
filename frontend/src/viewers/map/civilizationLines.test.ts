import { expect, it } from 'vitest'
import type { NetworkLayer, Roads } from '../../api/settlements'
import { paintNetwork } from './civilizationLines'

const roads: Roads = {
  schema: 'roads-v1', planet: 'p', key: 'k', level: 1, grid: 'm',
  routes: [], isolated: [], nodes: [[179, 2], [-179, 3], [-177, 4]], segments: [[0, 1, 1], [1, 2, 0]],
}

function paths(wrap: number, detail: boolean, hideEast = false, layer: NetworkLayer = roads) {
  const xs: number[] = []
  const ctx = {
    save() {}, restore() {}, setLineDash() {}, rect() {}, clip() {}, stroke() {}, beginPath() {},
    moveTo(x: number) { xs.push(x) }, lineTo(x: number) { xs.push(x) },
  } as unknown as OffscreenCanvasRenderingContext2D
  paintNetwork(ctx, layer, (lon, lat, out) => {
    out.x = 180 + lon
    out.y = 90 - lat
    return !hideEast || lon < 0
  }, 360, 180, wrap, detail ? 'local' : 'regional')
  return xs
}

it('splits a road across both map edges and suppresses local roads at low zoom', () => {
  expect(paths(360, false)).toEqual([359, 361, -1, 1])
  expect(paths(360, true)).toEqual([1, 3, 359, 361, -1, 1])
})

it('never draws through the back of the globe', () => {
  expect(paths(0, true, true)).toEqual([1, 3])
})

it('splits sea routes at the cut and restarts after a hidden vertex', () => {
  const sea: NetworkLayer = {
    ...roads, schema: 'shipping-v1', ports: 2, berths: 2,
    routes: [{ from: 'a', to: 'b', path: [0,1,2], rank: 2, length_km: 4000 }],
  }
  expect(paths(360, false, false, sea)).toEqual([359,361,-1,1,3])
  expect(paths(0, false, true, sea)).toEqual([1,3])
})

const bend: Roads = {
  ...roads, nodes: [[0, 0], [100, 0], [100, 50]],
  segments: [[1, 0, 1], [1, 2, 1]],
  routes: [{ from: 'a', to: 'b', corridor: [], length_km: 1, segments: [0, 1] }],
}

function curves(layer: NetworkLayer, wrap = 0, scale = 1, hidden = -1, cubics: number[][] = []) {
  const result: number[][] = []
  let start: number[] = []
  const ctx = {
    save() {}, restore() {}, rect() {}, clip() {}, stroke() {}, beginPath() {}, setLineDash() {},
    lineTo(...args: number[]) { start = args },
    moveTo(...args: number[]) { start = args },
    bezierCurveTo(...args: number[]) { cubics.push([...start, ...args]) },
    quadraticCurveTo(...args: number[]) { result.push([...start, ...args]) },
  } as unknown as OffscreenCanvasRenderingContext2D
  paintNetwork(ctx, layer, (lon, lat, point) => {
    point.x = lon
    point.y = lat
    return lat !== hidden
  }, 360, 180, wrap, 'local', scale)
  return result
}

it('uses the checked sea turn in both projections and export and stops at the horizon or cut', () => {
  const sea: NetworkLayer = {
    ...bend, schema: 'shipping-v1', ports: 2, berths: 2,
    routes: [{ from: 'a', to: 'b', path: [0, 1, 2], turns: [[1, 245, 490]], rank: 0, length_km: 120 }],
  }
  const path = [[75.5, 0, 100, 0, 100, 24.5]]
  expect(curves(sea)).toEqual(path)
  expect(curves(sea, 360)).toEqual(path)
  expect(curves(sea, 360, 0.65)).toEqual(path)
  expect(curves(sea, 0, 1, 50)).toEqual([])
  expect(curves({ ...sea, nodes: [[-179, 0], [179, 0], [175, 5]] }, 360)).toEqual([])
  expect(curves({ ...sea, nodes: [[175, 0], [179, 0], [-179, 5]] }, 360)).toEqual([])
})

it('uses the same 49% tangent on a reversed road in a globe, flat map and scaled export', () => {
  const path = [[75.5, 0, 100, 0, 100, 24.5]]
  expect(curves(bend)).toEqual(path)
  expect(curves(bend, 360)).toEqual(path)
  expect(curves(bend, 360, 0.65)).toEqual(path)
  expect(curves(bend, 0, 1, 50)).toEqual([])
  expect(curves(bend)).toEqual(path)
})

it('pins route endpoints, branches, changes of rank, zero length legs and seam crossings', () => {
  const routes = [0, 1].map(i => ({ ...bend.routes[0], segments: [i] }))
  expect(curves({ ...bend, routes })).toEqual([])
  expect(curves({ ...bend, nodes: [...bend.nodes, [150, 20]], segments: [...bend.segments, [1, 3, 1]] })).toEqual([])
  expect(curves({ ...bend, segments: [[1, 0, 1], [1, 2, 0]] })).toEqual([])
  expect(curves({ ...bend, nodes: [[0, 0], [0, 0], [50, 40]] })).toEqual([])
  expect(curves({ ...bend, nodes: [[359, 0], [2, 20], [3, 50]] }, 360)).toEqual([])
})

it('rounds only the same district pair, once per shared vertex', () => {
  const districts = { ...bend, schema: 'districts-v1' as const, districts: [], unclaimed: 0 }
  expect(curves({ ...districts, edges: [[0, 1, 7, 9], [2, 1, 9, 7]] }))
    .toEqual([[75.5, 0, 100, 0, 100, 24.5]])
  expect(curves({ ...districts, edges: [[0, 1, 7, 9], [2, 1, 9, 3]] })).toEqual([])
})

it('interpolates a through-village road with a common tangent and never rounds across a branch', () => {
  const routes = [0, 1].map(i => ({ ...bend.routes[0], segments: [i] }))
  const cubics: number[][] = []
  const route = { ...bend, routes }
  expect(curves(route, 360, 1, -1, cubics)).toEqual([])
  expect(cubics).toHaveLength(2)
  // Both strokes start at the shared village even when the first arm is reversed.
  const [a, b] = cubics
  expect(a.slice(0, 2)).toEqual([100, 0])
  expect(b.slice(0, 2)).toEqual([100, 0])
  expect(a[2] + b[2]).toBeCloseTo(200)
  expect(a[3] + b[3]).toBeCloseTo(0)
  expect(a[3]).not.toBe(0)
  const fork: Roads = { ...route, nodes: [...bend.nodes, [140, 20]], segments: [...bend.segments, [1, 3, 0]] }
  const main: number[][] = []
  curves(fork, 360, 1, -1, main)
  expect(main).toEqual(cubics)
  const split: number[][] = []
  curves({ ...fork, segments: [...bend.segments, [1, 3, 1]] }, 360, 1, -1, split)
  expect(split).toHaveLength(0)
})
