import { it, expect } from 'vitest'
import { kmToLonLat } from '../packs/packCoords'
import { flightField, flightWeight, waterAt } from './flightSurface'

const frame = {
  centerLat: 30,
  centerLon: 179.999,
  radiusKm: 6371,
  extentKmX: 6,
  extentKmY: 6,
  projection: 'azimuthal_equidistant' as const,
}

it('samples the rounded lake from its own water level through the core and collar', () => {
  const rivers = { segs: [], flows: [], regimes: [], flowMax: 0 }
  const mask = new Uint8Array(81)
  for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) {
    if (x + y < 9) mask[y * 9 + x] = 2
  }
  const levels = new Float32Array(45).fill(17)
  const field = flightField({
    frame, spacing: 30, sea: 0, rivers, widths: [],
    raster: { width: 3, height: 3, values: new Float32Array(9).fill(90) },
    surround: new Float32Array(81).fill(90),
    mask: Uint8Array.of(2,2,2, 2,2,0, 2,0,2),
    lakeLevels: Float32Array.of(17,17,17,17,17,17,-24),
    surroundWater: { rivers, widths: [], mask, lakeLevels: levels },
  })
  function sample(x: number, y: number) {
    const { lon, lat } = kmToLonLat(x, y, frame)
    return field.water(lon, lat, -1)
  }
  expect(sample(2, -2)).toEqual({ kind: 'lake', level: -24 })
  expect(mask[5 * 9 + 5]).toBe(0)
  expect(sample(2, 0)?.kind).toBe('land')
  for (const x of [2.99, 3.01]) expect(sample(x, 2.8)?.level).toBe(17)
  // A sloping bank cuts into the nearest dry cell. No adjacent bed height
  // or mean between two distinct registered water levels can become a lake.
  let extended = false
  for (let y = 3.1; y <= 6.9; y += .2) for (let x = 3.1; x <= 6.9; x += .2) {
    const water = sample(x, y)
    if (water?.kind !== 'lake') continue
    expect(water.level).toBe(17)
    if (Math.round(x / 2) > Math.round(y / 2)) extended = true
  }
  expect(extended).toBe(true)
})
it('keeps a metre-scale bank across the date line and does not extend water into the skirt', () => {
  const field = flightField({
    frame,
    spacing: 30,
    sea: 0,
    raster: { width: 2, height: 2, values: Float32Array.of(0, 10, 20, 30) },
    surround: new Float32Array(16),
    mask: Uint8Array.of(1, 0, 2, 0),
    lakeLevels: Float32Array.of(36),
    widths: [4],
    rivers: {
      segs: [
        [
          [-1, 1],
          [1, 1],
        ],
      ],
      flows: [0.18],
      regimes: [1],
      flowMax: 0.18,
    },
  })
  const sample = (x: number, y: number, footprint = 0) => {
    const { lon, lat } = kmToLonLat(x, y, frame)
    return field.water(lon, lat, footprint)
  }
  expect(sample(-2, 1)?.kind).toBe('sea')
  expect(sample(-2, -1)?.level).toBe(36)
  expect(sample(1.001, 0.5)).toMatchObject({ kind: 'river', flow: 0.18, seasonal: true, width: 4 })
  expect(sample(1.003, 0.5)?.kind).toBe('land')
  expect(sample(1, 0.5, 0.01)?.opacity).toBeCloseTo(0.4)
  expect(sample(-3.01, 0.5)).toBeUndefined()
  const weight = flightWeight(field.frame, 2)
  const at = (x: number) => {
    const { lon, lat } = kmToLonLat(x, 0, frame)
    return weight(lat, lon)
  }
  expect(at(2.99)).toBe(1)
  expect(at(4.5)).toBeCloseTo(0.5)
  expect(at(6.1)).toBe(0)
})

it('uses the nearest segment through a wide channel even when the previous end cap overlaps', () => {
  const field = flightField({
    frame,
    spacing: 90,
    sea: 0,
    raster: { width: 2, height: 2, values: new Float32Array(4).fill(-0.3) },
    mask: new Uint8Array(4),
    widths: [220, 221],
    rivers: {
      segs: [[[0, 0], [0.09, 0]], [[0.09, 0], [0.18, 0]]],
      flows: [560, 563],
      regimes: [0, 0],
      flowMax: 563,
    },
  })
  for (const [y, flow] of [[0.045, 560], [0.135, 563]]) {
    const { lon, lat } = kmToLonLat(0, y, frame)
    const sample = field.water(lon, lat, 0.005)
    expect(sample).toMatchObject({ kind: 'river', flow, opacity: 1 })
    expect(sample?.bank).toBeCloseTo(0)
  }
})

it('keeps the first coastal collar unblended without expanding the registered rivers', () => {
  const field = flightField({
    frame, spacing: 30, sea: 0,
    raster: { width: 3, height: 3, values: new Float32Array(9).fill(20) },
    surround: new Float32Array(81).fill(-5),
    mask: new Uint8Array(9), widths: [],
    rivers: { segs: [], flows: [], regimes: [], flowMax: 0 },
  })
  expect(field.raster.width).toBe(9)
  expect(field.raster.values[40]).toBe(20)
  expect(field.raster.values[13]).toBe(-5)
  const weight = flightWeight(field.frame, 3)
  for (const [y, expected] of [[5.6, 1], [7.5, 0.5], [9.01, 0]]) {
    const { lon, lat } = kmToLonLat(0, y, frame)
    expect(weight(lat, lon)).toBeCloseTo(expected)
    expect(field.water(lon, lat)).toBeUndefined()
  }
})

it('continues the same reach across the cut and blends into a broader window only at the outer rim', () => {
  const mask = new Uint8Array(36)
  mask[0] = 1
  mask[5] = 2
  const river = { segs: [[[0, -10], [0, 10]]], flows: [800], regimes: [0], flowMax: 800 }
  const field = flightField({
    frame, spacing: 90, sea: 0,
    raster: { width: 2, height: 2, values: new Float32Array(4).fill(10) },
    surround: new Float32Array(36).fill(9),
    mask: new Uint8Array(4), widths: [],
    rivers: { segs: [], flows: [], regimes: [], flowMax: 0 },
    surroundWater: { rivers: river, widths: [240], mask, lakeLevels: Float32Array.of(17) },
  })
  const fine = { flight: field, nativeWeight: flightWeight(field.frame, 3) }
  function sample(x: number, y: number, coarse = false) {
    const { lon, lat } = kmToLonLat(x, y, frame)
    return waterAt(coarse ? [fine, { flight: field }] : [fine], lon, lat, 0.01)
  }
  for (const x of [2.99, 3.01, 5.99]) {
    expect(sample(x, 0)).toMatchObject({ kind: 'river', flow: 800, width: 240, opacity: 1 })
  }
  expect(sample(-7.4, 7.4)?.kind).toBe('sea')
  expect(sample(7.4, 7.4)).toMatchObject({ kind: 'lake', level: 17 })
  expect(sample(7.5, 0)?.opacity).toBeCloseTo(0.5)
  expect(sample(7.5, 0, true)?.opacity).toBeCloseTo(1)
  expect(sample(9.01, 0)).toBeUndefined()
})
