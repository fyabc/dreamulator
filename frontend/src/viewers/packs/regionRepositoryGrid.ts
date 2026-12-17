import { makeGlobalGrid } from '../../td-core/tdGeometry'
import { recipe } from '../../td-core/tdRecipe.ts'
import { normalizeRepositoryColumn, repositoryTileCorners, repositoryTileKey, repositoryWindowTiles,
  type RepositoryTile } from '../../td-core/tdWindow'
import type { LonLat } from '../map/utils/mapCoords'
import { kmToLonLat, type PackWindow } from './packCoords'

type ViewBounds = { west: number; east: number; south: number; north: number }
type GridEdge = { from: LonLat; to: LonLat; solid: boolean }

/** Visible portion of the global lattice. An edge shared by two tiles is
 * emitted once and becomes solid if either adjacent tile has been rendered. */
export function visibleRepositoryGrid(window: PackWindow, view: ViewBounds, coarseKm: number,
  rendered: readonly RepositoryTile[]): GridEdge[] {
  const limit = Math.PI * window.radiusKm * 0.99
  const margin = coarseKm * recipe.tileCells
  // The margin encloses the visible viewport in its recentered tangent frame.
  const spanXKm = Math.min(limit, view.east - view.west + 2 * margin)
  const spanYKm = Math.min(limit, view.north - view.south + 2 * margin)
  if (!(spanXKm > 0 && spanYKm > 0)) return []
  const center = kmToLonLat((view.west + view.east) / 2, (view.south + view.north) / 2, window)
  const charts = new Map(makeGlobalGrid(window.radiusKm, coarseKm).map(chart => [chart.chartId, chart]))
  const sampleWidth = Math.max(32, Math.ceil(spanXKm / coarseKm * 2), Math.ceil(32 * spanXKm / spanYKm))
  const tiles = repositoryWindowTiles({ ...center, spanXKm, spanYKm, radiusKm: window.radiusKm }, coarseKm, sampleWidth)
  const ready = new Set(rendered.map(repositoryTileKey))
  const edges = new Map<string, GridEdge>()
  const add = (key: string, from: LonLat, to: LonLat, solid: boolean) => {
    const edge = edges.get(key)
    if (edge) edge.solid ||= solid
    else edges.set(key, { from, to, solid })
  }
  for (const tile of tiles) {
    const { chartId, row, col } = tile
    const chart = charts.get(chartId)!
    const solid = ready.has(repositoryTileKey(tile))
    if (!solid && (row < 0 || row * recipe.tileCells >= chart.height ||
        (!chart.periodicX && (col < 0 || col * recipe.tileCells >= chart.width)))) continue
    const [nw, ne, se, sw] = repositoryTileCorners(chart, tile)
    const nextCol = normalizeRepositoryColumn(chart, col + 1)
    add(`${chartId}/h/${row}/${col}`, nw, ne, solid)
    add(`${chartId}/h/${row + 1}/${col}`, sw, se, solid)
    add(`${chartId}/v/${row}/${col}`, nw, sw, solid)
    add(`${chartId}/v/${row}/${nextCol}`, ne, se, solid)
  }
  return [...edges.values()]
}
