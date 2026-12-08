import { describe, expect, it } from 'vitest'
import { layerSourcePlan } from './layerSource'

const baseInput = {
  layer: 'terrain',
  baseSource: 'display' as const,
  baseOptions: ['display', 'truth', 'mesh'] as const,
  terrainBase: 'mesh' as const,
  smooth: false,
  smoothAvailable: false,
  observed: false,
  observedRaster: false,
  observedDetail: false,
}

describe('layerSourcePlan', () => {
  it('lists all terrain products on the terrain layer', () => {
    expect(layerSourcePlan(baseInput)).toEqual({
      kind: 'terrain',
      value: 'display',
      ids: ['display', 'truth', 'mesh'],
    })
  })

  it('defaults climate layers to model grid and offers smooth when available', () => {
    expect(layerSourcePlan({ ...baseInput, layer: 'temperature', smoothAvailable: true })).toEqual({
      kind: 'climate',
      value: 'grid',
      ids: ['grid', 'smooth'],
    })
    expect(layerSourcePlan({ ...baseInput, layer: 'temperature', smooth: true, smoothAvailable: true })).toEqual({
      kind: 'climate',
      value: 'smooth',
      ids: ['grid', 'smooth'],
    })
  })

  it('offers observed Beck raster on Earth Köppen when published', () => {
    expect(layerSourcePlan({ ...baseInput, layer: 'koppen', observed: true, observedRaster: true })).toEqual({
      kind: 'observed',
      value: 'grid',
      ids: ['grid', 'observedRaster'],
    })
    expect(layerSourcePlan({
      ...baseInput, layer: 'koppen', observed: true, observedRaster: true, observedDetail: true,
    })).toEqual({
      kind: 'observed',
      value: 'observedRaster',
      ids: ['grid', 'observedRaster'],
    })
  })

  it('returns fixed grid for layers without an alternate source', () => {
    expect(layerSourcePlan({ ...baseInput, layer: 'biomes' })).toEqual({
      kind: 'fixed',
      value: 'grid',
      ids: ['grid'],
    })
  })
})
