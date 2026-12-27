import { describe, expect, it } from 'vitest'
import type { NamingRegion } from '../../api/settlements'
import { initialLayerState } from '../../components/map/layerStateInit'
import { namingColors, regionColor, traitColors } from './namingRegions'
import { bakeCellLayer } from './terrainBuffers'
import { availableWorldLayers } from './useMapDisplayLayers'

describe('naming regions', () => {
  it('uses published availability before loading settlements and hides uniform presets', () => {
    const index = { settlements: true, monthly_fields: null, yearly: false }
    expect(availableWorldLayers(null, null, false, false, true, index).has('namingRegions')).toBe(false)
    expect(availableWorldLayers(null, null, false, false, false, { ...index, naming_regions: true }).has('namingRegions')).toBe(true)
    expect(availableWorldLayers(null, null, false, false, true, undefined, true).has('namingRegions')).toBe(true)
    expect(initialLayerState('namingRegions', false).layers.namingRegions).toBeGreaterThan(0)
  })

  it('colors local variants by shared origin or by origin adaptation in either projection', () => {
    const root: NamingRegion = {
      center_id: 's/1', origin_id: 's/1', cell_ids: [1], tradition: 'han', endings: [],
      origin_trait: 'mountain', local_trait: 'land',
    }
    const local = { ...root, center_id: 's/2', cell_ids: [2] }
    const other = { ...root, center_id: 's/3', origin_id: 's/3', cell_ids: [3] }
    const areas = [root, local, other]
    const colors = namingColors(areas, 'origin')
    expect(colors.get(1)).toEqual(colors.get(2))
    expect(colors.get(1)).not.toEqual(colors.get(3))
    expect(namingColors([...areas].reverse(), 'origin')).toEqual(colors)
    expect(namingColors(areas, 'trait').get(2)).toEqual(traitColors.mountain)
    expect(namingColors(areas, 'local').get(2)).toEqual(regionColor(local))
  })

  it('matches sparse cell ids and leaves water and unassigned cells transparent in both projections', () => {
    const region: NamingRegion = {
      center_id: 'civ/settlement/050088', origin_id: 'civ/settlement/050088',
      cell_ids: [50088, 11], tradition: 'han', endings: ['宁'],
    }
    const pixels = bakeCellLayer(namingColors([region]), 2, 2, new Uint32Array([11, 0, 9, 50088]), false)
    const color = [...regionColor(region), 255]
    expect([...pixels]).toEqual([0, 0, 0, 0, ...color, ...color, 0, 0, 0, 0])
  })
})
