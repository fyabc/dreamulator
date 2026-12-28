import { describe, expect, it } from 'vitest'
import { visibleRepositoryGrid } from './regionRepositoryGrid'
import type { PackWindow } from './packCoords'

const window: PackWindow = { centerLat: 39.99, centerLon: 22.91, radiusKm: 6371,
  extentKmX: 62, extentKmY: 49, projection: 'azimuthal_equidistant' }
const viewport = { west: -85, east: 85, south: -70, north: 70 }

describe('global repository grid', () => {
  it('clips overlapping model belts to their primary latitude range', () => {
    const area = { ...window, centerLat: 24.1, centerLon: 121.45 }
    const grid = visibleRepositoryGrid(area, viewport, 23, [])
    expect(grid.some(edge => edge.from.lat === 25 || edge.to.lat === 25)).toBe(true)
    for (const { from, to } of grid) expect((from.lat - 25) * (to.lat - 25)).toBeGreaterThanOrEqual(0)
  })

  it('draws the unrendered grid with dashed edges and draws shared edges only once', () => {
    const empty = visibleRepositoryGrid(window, viewport, 23, [])
    const mixed = visibleRepositoryGrid(window, viewport, 23, [
      { chartId: 'mid_n', row: 14, col: 189 },
      { chartId: 'mid_n', row: 15, col: 189 },
    ])
    expect(empty.length).toBeGreaterThan(7)
    expect(empty.every(edge => !edge.solid)).toBe(true)
    expect(mixed.filter(edge => edge.solid)).toHaveLength(7)
    expect(mixed.map(({ from, to }) => [from, to])).toEqual(empty.map(({ from, to }) => [from, to]))
  })
})
