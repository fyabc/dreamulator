import { describe, expect, it } from 'vitest'
import { climateDownloads } from './mapDownloads'
import { availableWorldLayers } from './useMapDisplayLayers'
import { trialTerrainCell } from './trialInspection'
import type { CVTMesh, VoronoiCell } from './types'

const cell: VoronoiCell = {
  id: 18, lon: 120, lat: 24, elevation: 640, neighbors: [], area_km2: 780,
  moisture: 0, plate_id: 'plate_1', biome: null, province_id: null,
  temperature_C: 0, precipitation_mm: 1000, domesticable_tags: [],
}
const mesh: CVTMesh = { seed: 1, num_cells: 1, cells: [cell], vertices: [], regions: [] }

describe('map data availability', () => {
  it('exposes available climate layers even when a later layer is absent', () => {
    const layers = availableWorldLayers(mesh, null, false)
    expect(layers).toContain('temperature')
    expect(layers).toContain('precipitation')
    expect(layers).not.toContain('biomes')
    expect(layers).not.toContain('domesticable')
    expect(layers).not.toContain('pressureError')
  })


  it('advertises monthly-only fields and settlements before fetching their payloads', () => {
    const index = { settlements: true, yearly: true,
      monthly_fields: ['t_monthly', 'p_monthly', 'slp_monthly', 'wind_east_monthly', 'wind_north_monthly'] }
    const layers = availableWorldLayers(null, null, false, false, false, index)
    for (const id of ['temperature', 'precipitation', 'temperatureRange', 'driestMonthPrecipitation',
      'settlements', 'slp', 'windSpeed', 'winds']) expect(layers).toContain(id)
    expect(layers).not.toContain('pressure')
  })

  it('loads published climate products only for consumers, preserving unindexed maps', () => {
    const index = { monthly_fields: ['t_monthly', 'p_monthly'], yearly: true, settlements: true }
    const both = { monthly: true, yearly: true }
    const neither = { monthly: false, yearly: false }
    expect(climateDownloads(undefined, 'satellite', null, false, false, false)).toEqual(both)
    expect(climateDownloads(index, 'satellite', null, false, false, false)).toEqual(neither)
    expect(climateDownloads(index, 'terrain', null, false, true, false)).toEqual(both)
    expect(climateDownloads(index, 'precipitation', null, false, false, false)).toEqual(both)
    expect(climateDownloads(index, 'ucc', null, false, false, true)).toEqual(both)
    for (const layer of ['temperature', 'temperatureRange', 'driestMonthPrecipitation', 'koppen'] as const) {
      expect(climateDownloads(index, layer, null, false, false, false)).toEqual({ monthly: true, yearly: false })
    }
    expect(climateDownloads(index, 'terrain', 'winds', false, false, false).monthly).toBe(true)
    expect(climateDownloads(index, 'terrain', null, true, false, false).monthly).toBe(true)
    expect(climateDownloads({ ...index, monthly_fields: [], yearly: false },
      'terrain', null, true, true, true)).toEqual(neither)
  })

  it('keeps the inspection geometry without copying any official result', () => {
    const terrain = trialTerrainCell(cell)
    expect(terrain).toMatchObject({ id: cell.id, lon: cell.lon, lat: cell.lat, elevation: cell.elevation, area_km2: cell.area_km2 })
    expect(terrain.plate_id).toBeUndefined()
    expect(terrain.moisture).toBeUndefined()
    expect(terrain.temperature_C).toBeUndefined()
    expect(terrain.precipitation_mm).toBeUndefined()
    expect(terrain.domesticable_tags).toBeUndefined()
  })
})
