import { describe, expect, it } from 'vitest'
import { isBrowserSystemCatalogUnbuilt } from './useWorldSystemCatalog'

describe('browser system catalog state', () => {
  const snapshotCatalog = {
    stars: [{ id: 'star_primary' }],
    bodies: [{ id: 'planet_terra' }],
  }

  it('treats an unbuilt browser world as unbuilt even when a snapshot catalog exists', () => {
    expect(isBrowserSystemCatalogUnbuilt(true, false, snapshotCatalog)).toBe(true)
    expect(isBrowserSystemCatalogUnbuilt(true, false, undefined)).toBe(true)
  })

  it('uses the built derived catalog and still flags an empty build catalog', () => {
    expect(isBrowserSystemCatalogUnbuilt(true, true, snapshotCatalog)).toBe(false)
    expect(isBrowserSystemCatalogUnbuilt(true, true, { stars: [], bodies: [] })).toBe(true)
  })

  it('leaves published and API worlds to the normal catalog/plan checks', () => {
    expect(isBrowserSystemCatalogUnbuilt(false, false, snapshotCatalog)).toBe(false)
    expect(isBrowserSystemCatalogUnbuilt(false, false, undefined)).toBe(false)
  })
})
