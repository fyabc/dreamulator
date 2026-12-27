import { expect, it } from 'vitest'
import { elevationPng } from '../packs/elevationRaster'
import { decodePngToFloat32 } from './utils/elevationDecode'
import { coastalSource, extendLakes, inlandLake } from './rasterDomain'
import { downscaledClimatePixels } from './climateDownscale'
import { processSurfaceJob, oceanReflectance } from './surfaceComposer'
import { getLayerTextures } from './layerBakes'
import type { CVTMesh, VoronoiCell } from './types'

it('keeps adjacent 16-bit codes distinct and shares the decode by blob identity', async () => {
  const values = Float32Array.of(0, 32767, 32768, 65535)
  const blob = await elevationPng({ width: 4, height: 1, values }, {})
  const first = decodePngToFloat32(blob)
  expect(decodePngToFloat32(blob)).toBe(first)
  expect(Array.from((await first).data, v => Math.round(v * 65535))).toEqual([...values])
})

it('crosses the dateline but does not borrow from distant islands or wrap latitude', () => {
  const source = coastalSource(20, 10, 200, (x, y) => y * 20 + x, i => i === 19)
  expect(source(0, 0)).toBe(19)
  expect(source(7, 0)).toBe(-1)
  expect(source(19, 9)).toBe(-1)
  expect(inlandLake({ is_lake: true, water_class: 'ocean' })).toBe(false)
})

it('fills an enclosed depression across the seam and stops at dry or ocean-class pixels', () => {
  const lakes = Uint8Array.of(0, 0, 0, 0, 1, 0, 0, 0, 0, 0)
  extendLakes(lakes, 5, i => i !== 2 && i !== 3 && i !== 7 && i !== 8)
  expect([...lakes]).toEqual([1, 1, 0, 0, 1, 1, 1, 0, 0, 1])
})

const cells = [
  { id: 70, water_class: 'land', elevation: 100, npp_gc_m2_yr: 220 },
  { id: 20, water_class: 'ocean', elevation: -100, npp_gc_m2_yr: 9999 },
  { id: 15, water_class: 'land', elevation: 100, is_lake: true, temperature_C: -1, npp_gc_m2_yr: 25 },
  { id: 61, water_class: 'land', elevation: 100 },
] as VoronoiCell[]
const cellIds = Uint32Array.of(70, 70, 15, 61, 20, 20)
const native = { elevation: Float32Array.of(1, 0.5, 1, 1, 0, 1), width: 6, height: 1, minM: -90, maxM: 110, seaLevelM: 10 }

it('retains raw coasts and packs the distinct fine shoreline and frozen lake at equal resolution', () => {
  const { coastlines } = getLayerTextures({
    terrainSource: 'mesh', elevation: native.elevation, width: 6, height: 1, seaLevel: 10,
    elevMinM: -90, elevMaxM: 110, waterDepthFactor: 1, flipHorizontal: false,
    cvtMesh: { cells } as CVTMesh, cellIdMap: cellIds,
  }, new Set())
  const channel = (c: number) => Array.from(coastlines.image.data).filter((_, i) => i % 4 === c)
  expect(coastlines.userData.dualCoast).toBe(true)
  expect(channel(0)).toEqual([255, 0, 0, 255, 0, 255])
  expect(channel(2)).toEqual([0, 0, 255, 0, 0, 0])
  expect(channel(3)).toEqual([0, 0, 0, 255, 255, 0])
})

it('covers newly resolved land but preserves actual gaps, lakes and pixels at sea level', () => {
  const pixels = downscaledClimatePixels('npp', cells, cellIds, 6, 1, 6, 1, 10, native, null, null)!
  expect(Array.from(pixels).filter((_, i) => i % 4 === 3)).toEqual([255, 0, 0, 0, 0, 255])
  expect(pixels.slice(-4)).toEqual(pixels.slice(0, 4))
})

it('samples the satellite shoreline from the exchange raster and borrows a dry biome across the seam', async () => {
  const pixels = await processSurfaceJob({
    blob: new Blob(), width: 6, height: 1, seaLevelM: 10, elevMinM: -90, elevMaxM: 110,
    cellIdMap: cellIds, ids: Uint32Array.from(cells, cell => cell.id), exchange: native,
    coarseFinal: new Float32Array(6).fill(50), land: Uint8Array.of(1, 0, 1, 1), lake: Uint8Array.of(0, 0, 1, 0),
    ice: new Float32Array(4), biome: ['green', 'sea', 'lake', 'green'],
    tables: { reflectance: { green: [0, 1, 0] }, whittaker: {} },
  })
  expect(Array.from(pixels.slice(-4))).toEqual([0, 255, 0, 255])
  expect(Array.from(pixels.slice(4, 7))).toEqual(oceanReflectance(0).map(v => Math.round(v * 255)))
})

it('smooths dry colours and visible ice, keeping lake and ocean pixels separate', async () => {
  const render = (ice: number) => processSurfaceJob({
    blob: new Blob(), width: 8, height: 1, seaLevelM: 0, elevMinM: -50, elevMaxM: 50,
    cellIdMap: Uint32Array.of(90, 90, 12, 12, 40, 90, 55, 90),
    ids: Uint32Array.of(12, 40, 55, 90),
    coarseFinal: Float32Array.of(10, 10, 10, 10, 10, 10, -40, 10),
    land: Uint8Array.of(1, 1, 0, 1), lake: Uint8Array.of(0, 1, 0, 0),
    ice: Float32Array.of(ice, 0, 0, 0), biome: ['green', 'blue', 'blue', 'red'],
    tables: { reflectance: { red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1] }, whittaker: {} },
  })
  const bare = await render(0)
  expect(Array.from(bare.slice(4, 12))).toEqual([191, 64, 0, 255, 64, 191, 0, 255])
  expect(Array.from(bare.slice(20, 24))).toEqual([255, 0, 0, 255])
  expect(Array.from(bare.slice(24, 27))).toEqual(oceanReflectance(40).map(v => Math.round(v * 255)))
  const frozen = await render(50)
  expect(await render(3000)).toEqual(frozen)
  expect(frozen[6]).toBeGreaterThan(0)
  expect(frozen.slice(16)).toEqual(bare.slice(16))
})
