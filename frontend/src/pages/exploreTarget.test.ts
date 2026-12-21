import { describe, expect, it } from 'vitest'
import { resolveExploreTarget } from './exploreTarget'

describe('resolveExploreTarget', () => {
  it('uses the route path for direct explorer deep links', () => {
    expect(resolveExploreTarget(
      { worldName: 'demo', planetId: 'satellite_demo' },
      new URLSearchParams(),
    )).toEqual({ world: 'demo', planet: 'satellite_demo' })
  })

  it('falls back to query parameters for legacy links', () => {
    expect(resolveExploreTarget(
      {},
      new URLSearchParams('world=demo&planet=satellite_demo'),
    )).toEqual({ world: 'demo', planet: 'satellite_demo' })
  })

  it('prefers the route path over conflicting query values', () => {
    expect(resolveExploreTarget(
      { worldName: 'demo', planetId: 'satellite_demo' },
      new URLSearchParams('world=earth&planet=earth'),
    )).toEqual({ world: 'demo', planet: 'satellite_demo' })
  })

  it('returns empty fields when neither source identifies a target', () => {
    expect(resolveExploreTarget({}, new URLSearchParams())).toEqual({ world: '', planet: '' })
  })
})
