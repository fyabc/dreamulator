import { recipe } from '../../td-core/tdRecipe.ts'
import { boundaryWeights, latlonToCell, makeGlobalGrid, type RefinementChart } from '../../td-core/tdGeometry.ts'
import { normalizeRepositoryColumn, repositoryTileCorners, repositoryTileKey as tileKey, repositoryTilePixels, repositoryWindowSize, repositoryWindowTiles,
  type RepositoryTile, type WindowSpec } from '../../td-core/tdWindow.ts'
import { resizeElevation, type ElevationRaster } from './elevationRaster'
import { pxToLonLat, wrapLon, type PackWindow } from './packCoords'
import { coarseKmForTier, type TerrainTier } from './terrainModelSource'
import type { LatentBatchSize } from './terrainBatch'
import type { ChartCoverage, TileCoverageBox } from './types'

export type BrowserTileScope = { world: string; planet: string; branch: string | null; climateResult?: string }
export type BrowserRepositoryTile = RepositoryTile & {
  id: string
  scope: string
  tier: TerrainTier
  radiusKm: number
  signature: string
  latentBatchSize: LatentBatchSize
  data: Blob
}

export const browserTileScope = (scope: BrowserTileScope) =>
  JSON.stringify([scope.world, scope.planet, scope.branch, scope.climateResult ?? null])
export const browserTileId = (scope: BrowserTileScope, tier: TerrainTier, tile: RepositoryTile) =>
  JSON.stringify([browserTileScope(scope), tier, tile.chartId, tile.row, tile.col])
export const browserTileBytes = repositoryTilePixels ** 2 * Float32Array.BYTES_PER_ELEMENT

async function tileStore<T>(mode: IDBTransactionMode, request: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('dreamulator-refinement-tiles', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('tiles', { keyPath: 'id' }).createIndex('scope', 'scope')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('tiles', mode)
      const result = request(transaction.objectStore('tiles'))
      transaction.oncomplete = () => resolve(result.result)
      transaction.onabort = () => reject(transaction.error ?? result.error)
    })
  } finally { db.close() }
}

export const listBrowserRefinementTiles = (scope: BrowserTileScope): Promise<BrowserRepositoryTile[]> =>
  tileStore('readonly', store => store.index('scope').getAll(browserTileScope(scope)))
export const putBrowserRefinementTile = (tile: BrowserRepositoryTile) => tileStore('readwrite', store => store.put(tile))
export const deleteBrowserRefinementTile = (id: string) => tileStore('readwrite', store => store.delete(id))

export function refinementWindowSpec(window: PackWindow): WindowSpec {
  return { lat: window.centerLat, lon: window.centerLon, radiusKm: window.radiusKm,
    spanXKm: window.extentKmX, spanYKm: window.extentKmY }
}

export function browserTileCorners(tile: BrowserRepositoryTile) {
  const charts = makeGlobalGrid(tile.radiusKm, coarseKmForTier(tile.tier))
  const chart = charts.find(({ chartId }) => chartId === tile.chartId)
  return chart ? repositoryTileCorners(chart, tile) : []
}

export function browserTileCharts(tiles: BrowserRepositoryTile[], tier: string): ChartCoverage[] {
  const groups = new Map<string, TileCoverageBox[]>()
  for (const tile of tiles) {
    if (tier !== 'browser' && tile.tier !== tier) continue
    const corners = browserTileCorners(tile)
    if (!corners.length) continue
    const anchor = corners[0].lon
    const lons = corners.map(({ lon }) => anchor + wrapLon(lon - anchor))
    const lats = corners.map(({ lat }) => lat)
    const boxes = groups.get(tile.chartId) ?? []
    boxes.push({ tile_row: tile.row, tile_col: tile.col, lat_min: Math.min(...lats), lat_max: Math.max(...lats),
      lon_min: Math.min(...lons), lon_max: Math.max(...lons) })
    groups.set(tile.chartId, boxes)
  }
  return [...groups].map(([chart_id, tile_boxes]) => ({ chart_id, kind: 'browser', tiles_count: tile_boxes.length, tile_boxes }))
}

function sampleTile(chart: RefinementChart, tiles: ReadonlyMap<string, Float32Array>, lat: number, lon: number) {
  const side = repositoryTilePixels
  const { row, col } = latlonToCell(chart, lat, lon)
  const y = (row + 0.5) * recipe.pixelsPerCell
  const x = (col + 0.5) * recipe.pixelsPerCell
  const tr = Math.floor(y / side)
  const tc = Math.floor(x / side)
  const current = tiles.get(tileKey({ chartId: chart.chartId, row: tr, col: normalizeRepositoryColumn(chart, tc) }))
  if (!current) return undefined
  const left = Math.floor(x - 0.5), top = Math.floor(y - 0.5)
  const east = x - 0.5 - left, south = y - 0.5 - top
  const step = (r: number, c: number) => {
    const tileRow = Math.floor(r / side), tileCol = Math.floor(c / side)
    if (tileRow === tr && tileCol === tc) return current[(r - tr * side) * side + c - tc * side]
    const neighbour = tiles.get(tileKey({ chartId: chart.chartId, row: tileRow, col: normalizeRepositoryColumn(chart, tileCol) }))
    if (neighbour) return neighbour[(r - tileRow * side) * side + c - tileCol * side]
    const clampedRow = Math.max(0, Math.min(side - 1, r - tr * side))
    const clampedCol = Math.max(0, Math.min(side - 1, c - tc * side))
    return current[clampedRow * side + clampedCol]
  }
  return (step(top, left) * (1 - east) + step(top, left + 1) * east) * (1 - south) +
    (step(top + 1, left) * (1 - east) + step(top + 1, left + 1) * east) * south
}

/** Sample fixed chart tiles into a map window, with the API's boundary weights
 * and original elevation for coverage that has not been generated. */
export async function sampleBrowserRefinementTiles(window: PackWindow, original: ElevationRaster,
  tier: TerrainTier, inventory: BrowserRepositoryTile[], width = 512): Promise<ElevationRaster | null> {
  if (!inventory.length) return null
  const spec = refinementWindowSpec(window)
  const coarse = coarseKmForTier(tier)
  const needed = repositoryWindowTiles(spec, coarse)
  const selected = new Set(needed.map(tileKey))
  const arrays = new Map(await Promise.all(inventory
    .filter(tile => tile.tier === tier && tile.radiusKm === window.radiusKm && tile.data.size === browserTileBytes &&
      selected.has(tileKey(tile)))
    .map(async tile => [tileKey(tile), new Float32Array(await tile.data.arrayBuffer())] as const)))
  if (!arrays.size) return null
  const active = new Set(needed.map(tile => tile.chartId))
  const charts = makeGlobalGrid(window.radiusKm, coarse).filter(chart => active.has(chart.chartId))
  const { nX, nY } = repositoryWindowSize(spec, coarse, width)
  const values = resizeElevation(original, nX, nY).values.slice()
  let covered = false
  for (let row = 0; row < nY; row++) {
    for (let col = 0; col < nX; col++) {
      const { lat, lon } = pxToLonLat(col, row, nX, nY, window)
      const index = row * nX + col
      if (charts.length === 1) {
        const sample = sampleTile(charts[0], arrays, lat, lon)
        if (sample !== undefined) { values[index] = sample; covered = true }
        continue
      }
      let sum = 0, weight = 0
      const weights = boundaryWeights(lat, window.radiusKm)
      for (const chart of charts) {
        const w = weights[chart.chartId]
        if (!w) continue
        const sample = sampleTile(chart, arrays, lat, lon)
        sum += w * (sample ?? values[index])
        weight += w
        if (sample !== undefined) covered = true
      }
      if (weight) values[index] = sum / weight
    }
  }
  return covered ? { width: nX, height: nY, values } : null
}
