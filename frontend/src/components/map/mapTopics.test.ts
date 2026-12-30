import { describe, expect, it } from 'vitest'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { CVTMesh } from '../../viewers/map/types'
import { availableWorldLayers } from '../../viewers/map/useMapDisplayLayers'
import { filterLayerGroups } from './layerSearch'
import { activeMainLayerId, initialLayerState, linkedOverlays } from './layerStateInit'
import { mapTopic, needsMonth, switchField, timeTarget } from './mapTopics'

const samples = new Float32Array(12)
const monthly = { numCells: 1, months: 12, tMonthly: samples, pMonthly: samples,
  windEastMonthly: samples, windNorthMonthly: samples } as MonthlyClimateData

describe('global map topics', () => {
  it('offers only fields available for the current world and dataset', () => {
    const pressures = new Set(['pressure', 'slp'] as const)
    expect(mapTopic('pressure', pressures, false)).toBeUndefined()
    expect(mapTopic('slp', pressures, true)?.options).toEqual(['pressure', 'slp'])
    expect(mapTopic('biomes', new Set(['biomes']), false)).toBeUndefined()
    expect(mapTopic('npp', new Set(['biomes', 'npp']), false)?.options).toEqual(['biomes', 'npp'])
    expect(mapTopic('landsea', new Set(['terrain', 'landsea']), false)?.name).toBe('terrain')
  })

  it('requires a complete orbit for the two summaries', () => {
    const annual = { cells: [{ temperature_C: 0, precipitation_mm: 0 }] } as CVTMesh
    for (const data of [null, { ...monthly, months: 6 }]) {
      const fields = availableWorldLayers(annual, data, false)
      expect(fields.has('temperatureRange')).toBe(false)
      expect(fields.has('driestMonthPrecipitation')).toBe(false)
    }
    expect(availableWorldLayers(annual, monthly, false).has('temperatureRange')).toBe(true)
    expect(needsMonth('temperature', annual)).toBe(false)
    expect(needsMonth('windSpeed', annual)).toBe(true)
  })

  it('keeps the overlay links and opacity when switching variables', () => {
    const state = initialLayerState('temperature', false, 'rivers,winds,currents')
    state.layers.temperature = 0.6
    const next = switchField(state, 'temperature', 'temperatureRange')
    expect(next.inspectedLayer).toBe('temperatureRange')
    expect(next.layers.temperatureRange).toBe(0.6)
    expect(next.layers.temperature).toBe(0)
    const restored = initialLayerState(activeMainLayerId(next), false, linkedOverlays(next))
    expect(activeMainLayerId(restored)).toBe('temperatureRange')
    expect(linkedOverlays(restored)).toBe('rivers,winds,currents')
  })

  it('scopes the calendar to the visible field or a valid wind overlay', () => {
    expect(timeTarget('temperature', true, monthly)).toBe('temperature')
    expect(timeTarget('pressure', false, monthly)).toBeNull()
    expect(timeTarget('precipitation', false, null)).toBeNull()
    for (const id of ['terrain', 'npp', 'temperatureRange', 'namingRegions', 'koppen'] as const) {
      expect(timeTarget(id, false, monthly)).toBeNull()
      expect(timeTarget(id, true, monthly)).toBe('winds')
      expect(timeTarget(id, true, { ...monthly, windNorthMonthly: samples.slice(1) })).toBeNull()
    }
  })

  it('finds a grouped row by its secondary field name', () => {
    const groups = [{ id: 'eco', label: 'Ecology', radioMembers: [
      { id: 'biomes', label: 'Vegetation', aliases: ['npp', '净初级生产力'] },
    ], toggleMembers: [] }]
    for (const name of ['NPP', '生产力']) expect(filterLayerGroups(groups, name, key => [key])).toHaveLength(1)
  })
})
