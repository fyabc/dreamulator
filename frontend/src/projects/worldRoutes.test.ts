import { describe, expect, it } from 'vitest'
import { mapExportPath, routePlanetId, worldMapPath } from './worldRoutes'

describe('world navigation', () => {
  it('defaults to a globe with or without a selected planet', () => {
    expect(worldMapPath('demo')).toBe('/worlds/demo/globe')
    expect(worldMapPath('my world', 'a b')).toBe('/worlds/my%20world/globe/a%20b')
  })

  it('opens the official map export for the chosen planet and branch', () => {
    const url = new URL(mapExportPath('name a', 'body 1', 'same & different'), 'https://example.test')
    expect(url.pathname).toBe('/worlds/name%20a/globe/body%201')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      branch: 'same & different', export: 'map', layer: 'terrain', result: 'official',
    })
    expect(mapExportPath('demo', 'moon', null)).not.toContain('branch')
  })

  it.each(['map', 'globe', 'explore'])('recognizes planet paths on %s', view => {
    expect(routePlanetId(view, 'satellite_demo')).toBe('satellite_demo')
  })

  it('never interprets a city or branch as a planet', () => {
    expect(routePlanetId('city', '050088')).toBeUndefined()
    expect(routePlanetId('civmap', 'climate-dev')).toBeUndefined()
  })
})
