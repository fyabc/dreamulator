import { describe, expect, it, vi } from 'vitest'
import { LinearMipmapLinearFilter, RepeatWrapping } from 'three'
import { bakeTerrainBuffers, type TerrainJob } from './terrainBuffers'
import { cachedLayers, prepareBase, releaseLayerUploads, bakeAnnualWindSpeed, bakeMonthlyLayer, getLayerTextures, type OverlayName } from './layerBakes'
import type { CVTMesh, VoronoiCell } from './types'
import { temperatureColor } from './utils/colorScales'
import { scalarColor, windSpeedScale } from './scalarLayers'
import { GLOBAL_TEXTURE_ANISOTROPY } from './textureQuality'

it('releases GPU listeners without rebaking the cached raster', () => {
  const inputs = { cvtMesh: null, cellIdMap: null, elevation: Float32Array.of(1, 0), width: 2, height: 1,
    seaLevel: 0, elevMinM: -1, elevMaxM: 1, waterDepthFactor: 1, flipHorizontal: false }
  const layers = getLayerTextures(inputs, new Set())
  const released = vi.fn()
  const textures = [layers.terrainThematic, layers.coastlines, layers.temperature]
  for (const texture of textures) texture.addEventListener('dispose', released)
  releaseLayerUploads()
  expect(released).toHaveBeenCalledTimes(textures.length)
  for (const texture of textures) texture.removeEventListener('dispose', released)
  expect(cachedLayers(inputs, new Set())?.terrainThematic).toBe(layers.terrainThematic)
})

it('keeps one-pixel coastlines available to a smaller climate render target', () => {
  const { coastlines } = getLayerTextures({
    terrainSource: 'raster', elevation: Float32Array.of(1, 1, 1, 1, 0, 0, 0, 0),
    width: 4, height: 2, seaLevel: 0, elevMinM: -100, elevMaxM: 100,
    waterDepthFactor: 1, flipHorizontal: false, cvtMesh: null, cellIdMap: null,
  }, new Set<OverlayName>())
  expect(coastlines.generateMipmaps).toBe(true)
  expect(coastlines.minFilter).toBe(LinearMipmapLinearFilter)
  expect(coastlines.wrapS).toBe(RepeatWrapping)
  expect(coastlines.anisotropy).toBe(GLOBAL_TEXTURE_ANISOTROPY)
  expect(GLOBAL_TEXTURE_ANISOTROPY).toBe(16)
})

describe('model-grid ocean climate layers', () => {
  it('uses paired annual and monthly wind components for the resultant speed layer', () => {
    const mesh: CVTMesh = { num_cells: 2, seed: 1, vertices: [], regions: [], cells: [
      { id: 7, elevation: -4000, wind_east_m_s: 3, wind_north_m_s: 4 },
      { id: 8, elevation: 800, wind_east_m_s: 7, wind_north_m_s: null },
    ] as VoronoiCell[] }
    const cellIdMap = new Uint32Array([7, 8])
    const annual = bakeAnnualWindSpeed(mesh, cellIdMap, 2, 1, false)
    expect(Array.from(annual.image.data)).toEqual([...scalarColor(windSpeedScale, 5), 255, 0, 0, 0, 0])

    const monthly = { numCells: 2, months: 2, tMonthly: new Float32Array(4), pMonthly: new Float32Array(4),
      temperatureRangeC: [0, 0] as [number, number], precipitationRangeMm: [0, 0] as [number, number],
      windEastMonthly: Float32Array.of(0, -6, 0, 7), windNorthMonthly: Float32Array.of(0, 8, 0, NaN) }
    const selected = bakeMonthlyLayer(monthly, 1, 'windSpeed', mesh, cellIdMap, 2, 1, false)
    expect(Array.from(selected.image.data)).toEqual([...scalarColor(windSpeedScale, 10), 255, 0, 0, 0, 0])
  })

  it('uses stored annual and monthly values, with transparent missing cells', () => {
    const mesh: CVTMesh = { num_cells: 2, seed: 1, vertices: [], regions: [], cells: [
      { id: 7, elevation: -4000, water_class: 'ocean', temperature_C: 25, precipitation_mm: 80,
        koppen_class: 'Ocean', temperature_coldest_month_C: 22 },
      { id: 8, elevation: -4000, water_class: 'ocean' },
    ] as VoronoiCell[] }
    const cellIdMap = new Uint32Array([7, 8])
    const annual = getLayerTextures({ cvtMesh: mesh, elevation: new Float32Array([0, 0]), width: 2,
      height: 1, cellIdMap, seaLevel: 0, elevMinM: -4000, elevMaxM: 4000,
      waterDepthFactor: 1, flipHorizontal: false })
    expect(Array.from(annual.temperature.image.data)).toEqual([...temperatureColor(25), 255, 0, 0, 0, 0])
    expect(annual.precipitation.image.data[3]).toBe(255)
    expect(annual.precipitation.image.data[7]).toBe(0)
    expect(Array.from(annual.koppen.image.data.slice(0, 4))).toEqual([22, 133, 130, 255])

    const monthly = { numCells: 2, months: 1, tMonthly: new Float32Array([22, NaN]), pMonthly: new Float32Array([4, NaN]),
      temperatureRangeC: [22, 22] as [number, number], precipitationRangeMm: [4, 4] as [number, number] }
    const temperature = bakeMonthlyLayer(monthly, 0, 'temperature', mesh, cellIdMap, 2, 1, false)
    const precipitation = bakeMonthlyLayer(monthly, 0, 'precipitation', mesh, cellIdMap, 2, 1, false)
    expect(Array.from(temperature.image.data)).toEqual([...temperatureColor(22), 255, 0, 0, 0, 0])
    expect(precipitation.image.data[3]).toBe(255)
    expect(precipitation.image.data[7]).toBe(0)
  })

  it('bakes only the requested overlay layers and reuses the base cache', () => {
    const mesh: CVTMesh = { num_cells: 2, seed: 1, vertices: [], regions: [], cells: [
      { id: 7, elevation: -4000, water_class: 'ocean', temperature_C: 25, koppen_class: 'Ocean' },
      { id: 8, elevation: -4000, water_class: 'ocean', temperature_C: 3, koppen_class: 'Ocean' },
    ] as VoronoiCell[] }
    const inputs = { cvtMesh: mesh, elevation: new Float32Array([0, 0]), width: 2, height: 1,
      cellIdMap: new Uint32Array([7, 8]), seaLevel: 0, elevMinM: -4000, elevMaxM: 4000,
      waterDepthFactor: 1, flipHorizontal: false }
    const base = getLayerTextures(inputs, new Set<OverlayName>())
    expect(base.temperature.image.width).toBe(1)
    expect(base.koppen.image.width).toBe(1)
    const koppen = getLayerTextures(inputs, new Set<OverlayName>(['koppen']))
    expect(koppen.koppen.image.width).toBe(2)
    expect(koppen.temperature.image.width).toBe(1)
    expect(koppen.terrainThematic).toBe(base.terrainThematic)
  })

  it('keeps the raster base while the mesh is waiting for pixel IDs', () => {
    const base = { elevation: Float32Array.of(1, 0), width: 2, height: 1,
      seaLevel: 0, elevMinM: -1, elevMaxM: 1, waterDepthFactor: 1, flipHorizontal: false }
    const mesh: CVTMesh = { num_cells: 2, seed: 1, vertices: [], regions: [], cells: [
      { id: 0, elevation: 1 }, { id: 1, elevation: -1 },
    ] as VoronoiCell[] }
    const empty = new Set<OverlayName>()
    const initial = getLayerTextures({ ...base, terrainSource: 'raster', cvtMesh: null, cellIdMap: null }, empty)
    const pending = getLayerTextures({ ...base, terrainSource: 'mesh', cvtMesh: mesh, cellIdMap: null }, empty)
    expect(pending.terrainThematic).toBe(initial.terrainThematic)
    const ready = getLayerTextures({ ...base, terrainSource: 'mesh', cvtMesh: mesh,
      cellIdMap: Uint32Array.of(0, 1) }, empty)
    expect(ready.terrainThematic).not.toBe(initial.terrainThematic)
  })

  it('skips unrelated palettes and preserves sparse IDs, transparent pixels and both flips', () => {
    const cells = [
      { id: 1, temperature_C: 10 },
      { id: 4_000_000_000, temperature_C: 25 },
    ] as VoronoiCell[]
    Object.defineProperty(cells[0], 'biome', {
      get() { throw new Error('temperature must not evaluate the biome palette') },
    })
    const inputs = {
      cvtMesh: { num_cells: 2, seed: 1, vertices: [], regions: [], cells },
      elevation: Float32Array.of(1, 0, 0, 1), width: 2, height: 2,
      cellIdMap: Uint32Array.of(1, 4_000_000_000, 0xffffffff, 1),
      terrainSource: 'raster' as const, seaLevel: 0, elevMinM: -1, elevMaxM: 1,
      waterDepthFactor: 1, flipHorizontal: false,
    }
    const needed = new Set<OverlayName>(['temperature'])
    const cool = [...temperatureColor(10), 255]
    const hot = [...temperatureColor(25), 255]
    const blank = [0, 0, 0, 0]
    const first = getLayerTextures(inputs, needed).temperature
    expect(Array.from(first.image.data)).toEqual([...blank, ...cool, ...cool, ...hot])
    expect(getLayerTextures(inputs, needed).temperature).toBe(first)
    const flipped = getLayerTextures({ ...inputs, flipHorizontal: true }, needed).temperature
    expect(Array.from(flipped.image.data)).toEqual([...cool, ...blank, ...hot, ...cool])
  })
})

it('ignores stale worker results and keeps the active raster until mesh pixels arrive', () => {
  const replies: (() => void)[] = []
  const terminate = vi.fn()
  class FakeWorker {
    terminate = terminate
    onmessage?: (event: { data: ReturnType<typeof bakeTerrainBuffers> }) => void
    postMessage(job: TerrainJob) {
      replies.push(() => this.onmessage?.({ data: bakeTerrainBuffers(job) }))
    }
  }
  vi.stubGlobal('Worker', FakeWorker)
  try {
    const ready = vi.fn()
    const empty = new Set<OverlayName>()
    const inputs = { elevation: Float32Array.of(0, 1), width: 2, height: 1, cellIdMap: null, cvtMesh: null,
      seaLevel: 0, elevMinM: -1, elevMaxM: 1, waterDepthFactor: 1, flipHorizontal: true }
    const stale = { ...inputs, elevation: Float32Array.of(1, 0) }
    const stop = prepareBase(stale, ready)
    stop?.()
    expect(terminate).toHaveBeenCalledOnce()
    const base = getLayerTextures(inputs, empty)
    const mesh = { ...inputs, cellIdMap: Uint32Array.of(8, 7), cvtMesh: {
      cells: [{ id: 8, elevation: 1, is_lake: true, temperature_C: -2 },
        { id: 7, elevation: -1, is_lake: true, water_class: 'ocean' }],
    } as CVTMesh }
    prepareBase(mesh, ready)
    expect(cachedLayers(mesh, empty)?.terrainThematic).toBe(base.terrainThematic)
    replies[1]()
    replies[0]()
    expect(ready).toHaveBeenCalledOnce()
    expect(cachedLayers(stale, empty)).toBeNull()
    expect(Array.from(cachedLayers(mesh, empty)!.landseaThematic.image.data))
      .toEqual([21, 101, 192, 255, 200, 225, 235, 255])
  } finally {
    vi.unstubAllGlobals()
  }
})
