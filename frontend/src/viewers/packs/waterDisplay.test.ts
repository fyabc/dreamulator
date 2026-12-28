import { expect, it } from 'vitest'
import { riverHighlight, riverSegments } from './regionPackLayers'
import { displayRelief, displayRivers, shoreline } from './waterDisplay'
import type { Sheet } from './regionSheet'

const rivers = {
  segs: [
    [[0, 0], [0, 1]], [[0, 1], [1, 1]], [[1, 1], [2, 1]],
    [[1, 0], [1, 1]], [[2, 1], [3, 1]],
  ],
  flows: [1, 2, 7, 5, 7],
  regimes: [1, 0, 0, 0, 0],
  flowMax: 7,
}

it('rounds bends without changing source attributes, forks, endpoints or the hit index', () => {
  const before = structuredClone(rivers)
  const view = displayRivers({ rivers, spacing: 90 })
  expect(rivers).toEqual(before)
  expect(view.segs[0][0]).toEqual([0, 0])
  expect(view.segs[0].slice(-1)[0]).toEqual([0.125, 0.875])
  expect(view.segs[0].slice(-1)[0]).toEqual(view.segs[1][0])
  expect(view.segs[1].slice(-1)[0]).toEqual([1, 1])
  expect(view.segs.slice(2)).toEqual(rivers.segs.slice(2))
  expect(riverHighlight(view)(1)).toEqual([view.segs[1], view.segs[0]])
  const find = riverSegments(view)
  expect(find({ x: 0.875, y: 0.125 }, 0.01)).toMatchObject({ index: 0, flow: 1, regime: 1 })
  expect(find({ x: 1, y: 0 }, 0.01)).toBeUndefined()
})

it('keeps neighbouring bends joined on long runs in either segment order', () => {
  const points = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [1, 4], [2, 4], [3, 4], [3, 5], [3, 6]]
  const segs = points.slice(1).map((b, i) => [points[i], b])
  const sheet = { rivers: { ...rivers, segs }, spacing: 90, widths: segs.map(() => 221) }
  const view = displayRivers(sheet).segs
  const reversed = { ...sheet, rivers: { ...rivers, segs: segs.slice().reverse() } }
  expect(displayRivers(reversed).segs.reverse()).toEqual(view)
  const narrow = displayRivers({ ...sheet, widths: segs.map(() => 4) })
  expect(narrow.segs[3]).toContainEqual([0, 3.5])
  expect(narrow.segs[4]).toContainEqual([0.5, 4])
  expect(view[3]).not.toContainEqual([0, 3.5])
  for (let i = 1; i < view.length; i++) expect(view[i][0]).toEqual(view[i - 1].slice(-1)[0])
  expect(view[0][0]).toEqual(points[0])
  expect(view.slice(-1)[0]?.slice(-1)[0]).toEqual(points.slice(-1)[0])
})

it('keeps every class at source centres and shares the continuous coast with the map preview', () => {
  const sheet: Sheet = {
    mask: Uint8Array.of(1,1,1,1,1, 1,0,1,1,0, 1,1,1,0,0, 1,1,0,0,0, 1,0,0,0,2),
    raster: { width: 5, height: 5, values: new Float32Array(25).fill(-2) },
    spacing: 90, sea: 0, rivers,
    frame: { centerLon: 0, centerLat: 0, extentKmX: 0.45, extentKmY: 0.45, radiusKm: 6371 },
  }
  const sea = shoreline(sheet)!
  for (let k = 0; k < 25; k++) {
    expect(sea((k % 5 + 0.5) / 5, (Math.floor(k / 5) + 0.5) / 5)).toBe(sheet.mask[k] === 1)
  }
  const display = displayRelief(sheet)
  expect(display.mask.slice(-1)[0]).toBe(2)
  let changed = 0
  for (let row = 0; row < 20; row++) for (let col = 0; col < 20; col++) {
    const k = row * 20 + col
    expect(display.mask[k] === 1).toBe(sea((col + 0.5) / 20, (row + 0.5) / 20))
    if (display.mask[k] !== sheet.mask[Math.floor(row / 4) * 5 + Math.floor(col / 4)]) changed++
  }
  expect(changed).toBeGreaterThan(0)
})
