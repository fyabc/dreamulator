import { expect, it } from 'vitest'
import { cropSheet, type Sheet } from './regionSheet'
import { riverHighlight } from './regionPackLayers'

it('clips the crossing reach and discards outside flow and regime when cropping', () => {
  const frame = { centerLat: 0, centerLon: 0, radiusKm: 6371, extentKmX: 6, extentKmY: 6 }
  const sheet: Sheet = {
    frame,
    spacing: 1000,
    widths: [54, 9],
    sea: 0,
    mask: Uint8Array.from({ length: 36 }, (_, i) => [0, 14, 21, 35].includes(i) ? 2 : 0),
    lakeLevels: Float32Array.of(1, 10, 20, 30),
    raster: { width: 6, height: 6, values: new Float32Array(36) },
    rivers: {
      segs: [
        [
          [2, -2],
          [2, 2],
        ],
        [
          [0, -2],
          [0, 2],
        ],
      ],
      flows: [34, 1],
      regimes: [0, 1],
      flowMax: 34,
    },
  }
  const crop = cropSheet(sheet, { ...frame, extentKmX: 2, extentKmY: 2 })
  expect(crop?.lakeLevels).toEqual(Float32Array.of(10, 20))
  expect(crop?.widths).toEqual([9])
  expect(crop?.rivers).toEqual({
    segs: [
      [
        [0, -1],
        [0, 1],
      ],
    ],
    flows: [1],
    regimes: [1],
    flowMax: 1,
  })
  expect(cropSheet(sheet, { ...frame, extentKmY: 6.1 })).toBeNull()
})

it('highlights connected segments without crossing a confluence', () => {
  const segs = [
    [
      [0, 0],
      [0, 1],
    ],
    [
      [0, 2],
      [0, 1],
    ],
    [
      [0, 2],
      [1, 2],
    ],
    [
      [0, 2],
      [0, 3],
    ],
  ]
  const stroke = riverHighlight({ segs, flows: [1, 1, 2, 3], regimes: [0, 0, 0, 0], flowMax: 3 })
  expect(stroke(0)).toEqual(segs.slice(0, 2))
  expect(stroke(3)).toEqual([segs[3]])
})
