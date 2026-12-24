import { expect, it, vi } from 'vitest'
import { IMAGERY_MAX_LEVEL, makeEllipsoid, makeTerrainProvider, makeTilingScheme } from './cesiumProviders'
import type { ExploreTileClient } from './exploreTileClient'

vi.mock('./cesiumBase', () => ({}))

function providerFor(radiusKm: number) {
  const ellipsoid = makeEllipsoid(radiusKm)
  return makeTerrainProvider(
    {} as ExploreTileClient, ellipsoid, makeTilingScheme(ellipsoid),
    { terrainErrors: 0, imageryErrors: 0 },
  )
}

it.each([[6816.97, 21], [3408.485, 20], [1, IMAGERY_MAX_LEVEL]])(
  'limits near-ground detail on a planet of radius %d km at level %d',
  (radiusKm, level) => {
    const provider = providerFor(radiusKm)
    const coarse = provider.getLevelMaximumGeometricError(level - 1)
    expect(coarse).toBe(provider.getLevelMaximumGeometricError(0) / 2 ** (level - 1))
    const fine = provider.getLevelMaximumGeometricError(level)
    expect(fine).toBeGreaterThan(0)
    expect(fine).toBeLessThan(coarse / 100)
    expect(provider.getLevelMaximumGeometricError(level + 1)).toBe(fine / 2)
  },
)
