import { describe, expect, it } from 'vitest'
import { bodySwitchQuery } from './bodySwitch'
import { compareParam, pairFrame, parsePair, validCard, wetSeason, type Pair } from './comparison'

describe('world discovery', () => {
  const a = { lon: 179, lat: 0 }, b = { lon: -179, lat: 0 }
  it('frames the short arc on both projections and keeps antipodes finite', () => {
    for (const flat of [true, false]) {
      expect(pairFrame(a, b, flat).lon).toBe(-180)
      expect(pairFrame(a, b, flat).angle).toBeCloseTo(Math.PI / 90)
    }
    expect(pairFrame(a, { ...b, lon: -1 }, false)).toMatchObject({ ...a, far: true })
    expect(pairFrame(a, a, true).angle).toBe(0)
  })
  it('keeps arbitrary picks across projection only within the original scope', () => {
    for (const pair of [[a, b], [null, a], [b, null]] as Pair[]) {
      const raw = compareParam('w', null, 'p', pair)
      expect(parsePair(raw, 'w', null, 'p')).toEqual(pair)
      expect(parsePair(raw, 'x', null, 'p')).toBeNull()
      expect(parsePair(raw, 'w', 'test', 'p')).toBeNull()
      expect(parsePair(raw, 'w', null, 'q')).toBeNull()
      expect(bodySwitchQuery(new URLSearchParams({ compare: raw, layer: 'terrain' }))).toBe('?layer=terrain')
    }
    expect(parsePair('invalid', 'w', null, 'p')).toBeNull()
    expect(parsePair(compareParam('w', null, 'p', [{lat:91,lon:0},null]), 'w', null, 'p')).toBeNull()
  })
  it('handles missing months, zero totals, and wet seasons crossing year end', () => {
    expect(wetSeason([10, ...Array(9).fill(0), 20, 10])).toEqual({ start: 10, percent: 100 })
    expect(wetSeason(Array(12).fill(0))).toBeNull()
    expect(wetSeason(Array(11).fill(1))).toBeNull()
    expect(wetSeason([NaN, ...Array(11).fill(1)])).toBeNull()
    expect(validCard({ kind: 'rain', points: [] })).toBe(false)
  })
})
