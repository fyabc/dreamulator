import { describe, expect, it } from 'vitest'
import type { MapResultMetadata } from '../../api/resultContract'
import { geologyBodies, geologyMapLink, geologyResult, waterShare } from './geologyModel'

describe('geology overview', () => {
  it('keeps map-only entries and prioritizes mapped bodies without losing inputs', () => {
    const bodies = [{ id: 'gas' }, { id: 'moon', name: 'A' }]
    expect(geologyBodies(bodies, ['moon', 'terrain', 'moon'])).toEqual([
      { planet: bodies[1], mapped: true },
      { planet: { id: 'terrain' }, mapped: true },
      { planet: bodies[0], mapped: false },
    ])
    expect(geologyBodies(bodies, []).map(entry => entry.mapped)).toEqual([false, false])
    expect(geologyBodies([], [])).toEqual([])
  })

  it('uses the reported elevation range and realized plate count only', () => {
    const result = (fields: Record<string, unknown>) => geologyResult(fields as MapResultMetadata)
    expect(result({ elevation_range_m: [-12, 0], num_plates: 7, source: ' DEM ' })).toEqual({
      elevation: { low: -12, high: 0 }, plates: 7, source: 'DEM',
    })
    expect(result({ elevation_min_m: -10000, elevation_max_m: 10000, num_plates: 0 })).toEqual(geologyResult())
    for (const range of [[2, 1], [NaN, 2], [0, null], [2]]) {
      expect(result({ elevation_range_m: range }).elevation).toBeUndefined()
    }
  })

  it('distinguishes dry surfaces from missing or invalid input', () => {
    const share = (water_coverage: number) => waterShare({ id: 'x', hydrosphere: { water_coverage } })
    expect([share(0), share(0.722), share(1)]).toEqual([0, 0.722, 1])
    expect(share(72)).toBeUndefined()
    expect(waterShare({ id: 'moon' })).toBeUndefined()
  })

  it('opens the selected body and layer on the current branch', () => {
    expect(geologyMapLink('demo', 'a b', 'hot & dry', 'plates'))
      .toBe('/worlds/demo/globe/a%20b?layer=terrain&overlays=plates&branch=hot+%26+dry')
    expect(geologyMapLink('earth', 'moon', null, 'terrain')).toBe('/worlds/earth/globe/moon?layer=terrain')
  })
})
