import { describe, expect, it } from 'vitest'
import { filterLayerGroups } from './layerSearch'

const wind = { id: 'winds', label: 'windDirection', disabled: true }
const temperature = { id: 'temperature', label: 'temp' }
const koppen = { id: 'koppen', label: 'classification' }
const climate = { id: 'climate', label: 'climate', radioMembers: [temperature, koppen], toggleMembers: [wind] }
const ecology = { id: 'ecology', label: 'ecology', radioMembers: [{ id: 'npp', label: 'production' }], toggleMembers: [] }
const groups = [climate, ecology]
const titles: Record<string, string[]> = {
  climate: ['气候', 'Climate'], ecology: ['生态', 'Ecology'], windDirection: ['风向箭头', 'Wind arrows'],
  temp: ['温度', 'Temperature'], classification: ['柯本', 'Köppen'], production: ['净初级生产力', 'Net Primary Productivity'],
}
const find = (query: string) => filterLayerGroups(groups, query, key => titles[key])

describe('layer panel search', () => {
  it('returns the original groups when cleared and preserves group order', () => {
    expect(find('  ')).toBe(groups)
    expect(find('气候')).toEqual([climate])
    expect(find('e').map(g => g.id)).toEqual(['climate', 'ecology'])
  })

  it('matches localized names, codes, case and accents', () => {
    expect(find('KoPPen')[0].radioMembers).toEqual([koppen])
    expect(find('KÖPPEN')[0].radioMembers).toEqual([koppen])
    expect(find('NPP')).toEqual([ecology])
    expect(find('温度')[0].radioMembers).toEqual([temperature])
    expect(find('net PRIMARY')).toEqual([ecology])
  })

  it('combines group and layer terms without changing the layer or its disabled state', () => {
    const result = find('  CLIMATE   风 ')
    expect(result).toHaveLength(1)
    expect(result[0].radioMembers).toEqual([])
    expect(result[0].toggleMembers[0]).toBe(wind)
    expect(climate.radioMembers).toHaveLength(2)
    expect(find('ecology wind')).toEqual([])
  })

  it('only searches the supplied rows, including catalogs with overlays only', () => {
    expect(filterLayerGroups([ecology], 'temperature', key => titles[key])).toEqual([])
    const overlays = [{ ...climate, radioMembers: [] }]
    expect(filterLayerGroups(overlays, 'wind', key => titles[key])).toEqual(overlays)
    expect(find('.*')).toEqual([])
  })
})
