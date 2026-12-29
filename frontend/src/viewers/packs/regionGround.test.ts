import { encode } from '@msgpack/msgpack'
import { expect, it } from 'vitest'
import { contextRivers, contextSample, decodeGround, mergeGround } from './regionGround'
import { kmToLonLat } from './packCoords'

const entry = {
  digest: 'cut', pair: 'pair', tier: '30m', requested_tier: '30m', fallback: null, tiles: [], bytes: 0,
  view: { lat: 5, lon: 179.999, span_km: 1, span_km_y: .5 },
}

function level(tier: string, step: number, low: number) {
  return {
    tier, step, low, left: -2, top: -2, width: 4, height: 4, quantum: .25,
    alpha: new Uint8Array(16).fill(255), values: new Uint8Array(32), marine: new Uint8Array(2),
  }
}
function fixture() {
  return {
    version: 1, digest: 'cut', pair: 'pair', parent: 'root', radius: 6371,
    levels: [level('720m', 10, 8), level('90m', 2, 3), level('30m', 1, -2)],
  }
}
const read = (p: ReturnType<typeof fixture>) => decodeGround(encode(p).slice().buffer as ArrayBuffer, 'root', entry, 6371)

it('uses the finest actual coverage across the date line and leaves the global raster beyond it', () => {
  const field = read(fixture())
  const at = (x: number) => contextSample(field, kmToLonLat(x, 0, field.frame))
  expect(at(1)).toMatchObject({ tier: '30m', value: -2, marine: false })
  expect(at(2)?.tier).toBe('90m')
  expect(at(10)?.tier).toBe('720m')
  expect(at(20)).toBeUndefined()
  const tile = { width: 1, height: 1, values: new Float32Array([52]) }
  mergeGround(field, field.frame, tile, 20, .5, 1)
  expect(tile.values[0]).toBe(52)
})

it('keeps the same local contrast at each geographic point at every tile zoom', () => {
  const field = read(fixture())
  const weight = (x: number, step: number) => {
    const tile = { width: 1, height: 1, values: new Float32Array([0]) }
    return mergeGround(field, field.frame, tile, x - step / 2, step / 2, step).weights[0]
  }
  for (const step of [.001, .1, 1]) {
    expect(weight(0, step)).toBe(1)
    expect(weight(.5, step)).toBe(1)
    expect(weight(1.5, step)).toBeCloseTo(.5)
    expect(weight(5, step)).toBeLessThan(.1)
    expect(weight(20, step)).toBe(0)
  }
})

it('blends native edges in height and skips incomplete stencils without inventing sea', () => {
  const packet = fixture()
  packet.levels[2].alpha.fill(128)
  const point = { lat: 5, lon: 179.999 }
  expect(contextSample(read(packet), point)?.value).toBeCloseTo(3 - 5 * 128 / 255)
  packet.levels[2].alpha[5] = 0
  packet.levels[1].marine.fill(255)
  expect(contextSample(read(packet), point)).toMatchObject({ tier: '90m', value: 3, marine: true })
})

it('rejects stale versions, malformed buffers, and reordered levels', () => {
  expect(() => read({ ...fixture(), pair: 'other' })).toThrow()
  expect(() => read({ ...fixture(), parent: 'other' })).toThrow()
  const p = fixture()
  p.levels.reverse()
  expect(() => read(p)).toThrow()
  p.levels.reverse()
  p.levels[0].values = new Uint8Array(1)
  expect(() => read(p)).toThrow()
})

it('shows lakes past the terrain levels but honours finer dry ground and water', () => {
  const packet = fixture()
  const bits = new Uint8Array(2).fill(255)
  const data = { ...packet, root_lakes: { size: 4, step: 30, bits } }
  Object.assign(data.levels[1], { lakes: bits })
  const field = read(data)
  const surface = (x: number) => {
    const tile = { width: 1, height: 1, values: new Float32Array([42]) }
    return mergeGround(field, field.frame, tile, x - .5, .5, 1).lakes[0]
  }
  expect(surface(65)).toBe(0)
  expect(surface(30)).toBe(1) // Global lake beyond all finer terrain.
  expect(surface(10)).toBe(0) // Coarse terrain supersedes the global lake.
  expect(surface(2)).toBe(1)  // A lake on the intermediate level.
  expect(surface(0)).toBe(0)  // Fine dry bed inside the coarser lake.
  expect(contextSample(field, { lat: 5, lon: 179.999 })).toMatchObject({ lake: false })
})

it('rejects overlapping sea and lake pixels and malformed lake buffers', () => {
  const packet = fixture()
  const bits = new Uint8Array([1, 0])
  Object.assign(packet.levels[0], { lakes: bits, marine: bits })
  expect(() => read(packet)).toThrow(/Overlapping/)
  const invalid = { ...fixture(), root_lakes: { size: 5, step: 30, bits } }
  expect(() => read(invalid)).toThrow(/lake mask/)
  invalid.root_lakes.size = 2048
  expect(() => read(invalid)).toThrow(/lake grid/)
})

function riverFixture() {
  const floats = (...a: number[]) => new Uint8Array(new Float32Array(a).buffer)
  return {
    ...fixture(),
    rivers: { tier: '30m', segments: floats(0, -1, 0, 0, 0, 0, 0, 1),
      flow: floats(3, 7), width_m: floats(10, 15), regime: new Uint8Array([1, 0]) },
  }
}

it('preserves the continuous drawing network across a cut and reprojects it for a moved crop', () => {
  const field = read(riverFixture())
  const chart = contextRivers(field, field.frame, 30)!
  expect(chart.segs).toEqual([[[0, -1], [0, 0]], [[0, 0], [0, 1]]])
  expect(chart.flows).toEqual([3, 7])
  expect(chart.regimes).toEqual([1, 0])
  const moved = kmToLonLat(.2, 0, field.frame)
  const next = contextRivers(field, { ...field.frame, centerLat: moved.lat, centerLon: moved.lon }, 30)!
  expect(next.segs[0][1][1]).toBeCloseTo(-.2)
  expect(next.segs[0][1]).toEqual(next.segs[1][0])
  expect(chart.segs[0][1]).toEqual([0, 0])
})

it('accepts older ground-only charts and rejects mixed tiers or inconsistent river attributes', () => {
  const old = read(fixture())
  expect(contextRivers(old, old.frame, 30)).toBeUndefined()
  const data = riverFixture()
  data.rivers.tier = '90m'
  expect(() => read(data)).toThrow()
  data.rivers.tier = '30m'
  data.rivers.regime[1] = 2
  expect(() => read(data)).toThrow()
  data.rivers.regime = new Uint8Array(1)
  expect(() => read(data)).toThrow()
})

it('uses the coarser spacing at native river contacts and rejects invalid layer jumps', () => {
  const packet = riverFixture()
  const rivers = { ...packet.rivers, depths: new Uint8Array([2, 3, 3, 4]), spacing_m: [50000, 10000, 2000, 1000] }
  const data = { ...packet, rivers }
  expect(read(data).rivers?.edgeSpacing).toEqual(new Float32Array([10000, 2000]))
  rivers.depths[0] = 1
  expect(() => read(data)).toThrow()
  rivers.depths = new Uint8Array([4, 3, 3, 2])
  rivers.spacing_m[3] = 500
  expect(() => read(data)).toThrow()
  rivers.spacing_m[3] = 1000
  rivers.depths = new Uint8Array([4, 3])
  expect(() => read(data)).toThrow()
})


it('accepts only the requested single elevation band and a matching graph', () => {
  const p = riverFixture()
  const packet = {
    ...p, lod: '90m', levels: [p.levels[1]],
    rivers: { ...p.rivers, tier: '90m', depths: new Uint8Array([2, 3, 3, 3]), spacing_m: [50000, 10000, 2000] },
  }
  const band = () => decodeGround(encode(packet).slice().buffer as ArrayBuffer, 'root', entry, 6371, '90m')
  expect(band().levels.map(l => l.tier)).toEqual(['90m'])
  expect(band().rivers?.edgeSpacing).toEqual(new Float32Array([10000, 2000]))
  packet.lod = '720m'
  expect(band).toThrow()
  packet.lod = '90m'
  packet.rivers.depths[1] = 4
  expect(band).toThrow()
})
