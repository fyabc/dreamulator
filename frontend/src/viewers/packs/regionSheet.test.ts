import { encode } from '@msgpack/msgpack'
import { expect, it } from 'vitest'
import { cropSheet, decodeSheet, type Sheet } from './regionSheet'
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

it('reads legacy flight sheets and validates optional outer water against the larger raster', () => {
  const view = { lat: 0, lon: 0, span_km: 3, span_km_y: 3 }
  const entry = { view, digest: 'cut', tier: '90m', requested_tier: '90m', tiles: [], bytes: 0, fallback: null }
  const bytes = new Uint8Array()
  const lines = { flow: bytes, width_m: bytes, segments: bytes, regime: bytes, lake_levels: bytes }
  const packet = {
    ...lines, view, version: 1, radius: 6371, digest: 'cut', planet: 'p', parent: 'root',
    tier: '90m', display: false, sea: 0, spacing: 90, width: 2, height: 2,
    elevation: new Uint8Array(16), mask: new Uint8Array(4), surround: new Uint8Array(64),
  }
  const decode = (surround_water?: object) => decodeSheet(
    encode({ ...packet, surround_water }).slice().buffer, 'p', 'root', entry, 6371, true)
  expect(decode().surroundWater).toBeUndefined()
  const mask = new Uint8Array(16)
  expect(decode({ ...lines, mask }).surroundWater?.mask).toEqual(mask)
  expect(() => decode({ ...lines, mask: packet.mask })).toThrow('Invalid flight water')
  mask[0] = 2
  expect(() => decode({ ...lines, mask })).toThrow('Invalid flight water')
  expect(() => decode({ ...lines, mask, lake_levels: new Uint8Array(4), width_m: undefined })).toThrow()
})
