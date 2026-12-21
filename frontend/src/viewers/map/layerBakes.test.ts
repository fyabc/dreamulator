import { describe, expect, it } from 'vitest'
import { LinearMipmapLinearFilter, RepeatWrapping } from 'three'
import { bakeAnnualWindSpeed, bakeMonthlyLayer, getLayerTextures, type OverlayName } from './layerBakes'
import type { CVTMesh, VoronoiCell } from './types'
import { temperatureColor } from './utils/colorScales'
import { scalarColor, windSpeedScale } from './scalarLayers'
import { GLOBAL_TEXTURE_ANISOTROPY } from './textureQuality'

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
})
