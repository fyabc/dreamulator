import { describe, expect, it } from 'vitest'
import { repositoryTilePixels, repositoryWindowTiles } from '../../td-core/tdWindow'
import { browserTileCharts, browserTileId, browserTileScope, refinementWindowSpec, sampleBrowserRefinementTiles,
  type BrowserRepositoryTile } from './browserRefinementTiles'
import type { PackWindow } from './packCoords'

const scope = { world: 'earth', planet: 'planet_earth', branch: null }
const first: PackWindow = { centerLat: 40, centerLon: 23, radiusKm: 6371, extentKmX: 46, extentKmY: 46, projection: 'azimuthal_equidistant' }
const second = { ...first, centerLat: 39.99, centerLon: 22.91, extentKmX: 62, extentKmY: 49 }

describe('browser fixed refinement repository', () => {
  it('plans the same fixed chart tiles for the overlapping API fixture windows', () => {
    const expected = [{ chartId: 'mid_n', row: 14, col: 189 }, { chartId: 'mid_n', row: 15, col: 189 }]
    expect(repositoryWindowTiles(refinementWindowSpec(first), 23)).toEqual(expected)
    expect(repositoryWindowTiles(refinementWindowSpec(second), 23)).toEqual(expected)
  })

  it('reads the fixed grid by coordinates and falls back to original elevation for missing tiles', async () => {
    const tile = { chartId: 'mid_n', row: 14, col: 189 }
    const stored: BrowserRepositoryTile = { ...tile, id: browserTileId(scope, '90m', tile), scope: browserTileScope(scope),
      signature: 'inputs', radiusKm: first.radiusKm, tier: '90m', latentBatchSize: 1,
      data: new Blob([new Float32Array(repositoryTilePixels ** 2).fill(70)]) }
    const original = { width: 1, height: 1, values: Float32Array.of(-3) }
    const composite = await sampleBrowserRefinementTiles(second, original, '90m', [stored], 128)
    expect(composite?.values.includes(70)).toBe(true)
    expect(composite?.values.includes(-3)).toBe(true)
    expect(original.values[0]).toBe(-3)
    const inventory = browserTileCharts([stored], '90m')
    expect(inventory[0]).toMatchObject({ chart_id: 'mid_n', tiles_count: 1, tile_boxes: [{ tile_row: 14, tile_col: 189 }] })
  })
})
