import { describe, expect, it } from 'vitest'
import { climateClasses, climateMapLink, climatePlanet, hasRange, hasValue } from './climateModel'

describe('climate overview', () => {
  it('uses land cell counts without treating ocean, invalid or absent records as climate classes', () => {
    expect(climateClasses({ Af: 1, Dfc: 3, Ocean: 5, Cfa: 0, EF: -1, unknown: 1 })).toEqual([
      { code: 'Dfc', share: .75 }, { code: 'Af', share: .25 },
    ])
    expect(climateClasses(undefined)).toEqual([])
  })
  it('does not invent frequencies when the source supplies only a class list', () => {
    expect(climateClasses(['Af', 'ET', 'Af', 'Ocean'])).toEqual([
      { code: 'Af', share: undefined }, { code: 'ET', share: undefined },
    ])
  })
  it('allows zero but excludes missing, nonfinite and reversed values', () => {
    expect(hasValue(0)).toBe(true)
    expect(hasRange({ min: -2, max: 0 })).toBe(true)
    for (const min of [undefined, null, NaN, Infinity, 1]) expect(hasRange({ min, max: 0 })).toBe(false)
  })
  it('avoids links to unrelated maps when a result has no matching target', () => {
    expect(climatePlanet({ planet: { id: 'b' } }, ['a', 'b'])).toBe('b')
    expect(climatePlanet({ planet: { id: 'b' } }, ['a'])).toBeUndefined()
    expect(climatePlanet({}, ['a', 'b'])).toBeUndefined()
    expect(climatePlanet(null, ['a'])).toBeUndefined()
  })
  it('opens the selected branch in official result mode', () => {
    expect(climateMapLink('demo', 'b', 'wet+2', 'temperature'))
      .toBe('/worlds/demo/globe/b?layer=temperature&branch=wet%2B2&result=official')
    expect(climateMapLink('local', 'a', null, 'precipitation'))
      .toBe('/worlds/local/globe/a?layer=precipitation&result=official')
  })
})
