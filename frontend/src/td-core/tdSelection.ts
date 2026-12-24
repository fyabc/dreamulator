import { recipe } from './tdRecipe.ts'
import {
  repositoryTileKey, repositoryTilePlan, repositoryWindowSize, repositoryWindowTiles,
  type RepositoryTile, type WindowSpec,
} from './tdWindow.ts'

export function repositoryCoverage(window: WindowSpec, coarseKm: number, saved?: readonly RepositoryTile[]) {
  const tiles = repositoryWindowTiles(window, coarseKm)
  const keys = saved && new Set(saved.map(repositoryTileKey))
  const jobs = keys ? tiles.filter(tile => !keys.has(repositoryTileKey(tile))) : null
  return { tiles, jobs }
}

export function repositoryStages(tiles: readonly RepositoryTile[]) {
  const stages = { coarse: 0, base: 0, decoder: 0 }
  for (const tile of tiles) {
    const { totals } = repositoryTilePlan(tile)
    stages.coarse += totals.coarse
    stages.base += totals.base
    stages.decoder += totals.decoder
  }
  return stages
}

interface SelectionRequest {
  window: WindowSpec
  tier: '30m' | '90m'
  runtime: { kind: 'browser' } | { kind: 'server'; maxSpanKm: number }
  maxAxisPixels?: number
  saved?: RepositoryTile[]
}

export function planSelection({ window, tier, runtime, maxAxisPixels, saved }: SelectionRequest) {
  const coarseKm = recipe.coarseKm[tier]
  const { lat, lon, radiusKm, spanXKm, spanYKm } = window
  if (!Number.isFinite(coarseKm) || !Number.isFinite(radiusKm) || radiusKm <= 0 ||
      !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) {
    throw new Error('Invalid selection geometry or tier')
  }
  const browser = runtime.kind === 'browser'
  const minSpanKm = browser ? recipe.browserStage.minSpanKm : 0
  const maxSpanKm = browser ? recipe.browserStage.maxSpanKm : runtime.maxSpanKm
  if (!Number.isFinite(maxSpanKm) || maxSpanKm <= 0 ||
      (maxAxisPixels !== undefined && (!Number.isSafeInteger(maxAxisPixels) || maxAxisPixels <= 0))) {
    throw new Error('Invalid selection limits')
  }
  const { nX, nY } = repositoryWindowSize(window, coarseKm)
  const limits = { minSpanKm, maxSpanKm, maxAxisPixels: maxAxisPixels ?? null }
  const reason = Math.min(spanXKm, spanYKm) < minSpanKm ? 'below_min_span'
    : Math.max(spanXKm, spanYKm) > maxSpanKm ? 'above_max_span'
    : maxAxisPixels !== undefined && Math.max(nX, nY) > maxAxisPixels ? 'above_pixel_limit' : null
  const output = { nX, nY, pitchM: spanXKm * 1000 / nX, spanYKm: nY * spanXKm / nX }
  const base = { tier, runtime: runtime.kind, coarseKm, limits, output }
  if (reason) return { ...base, reason, tiles: null, jobs: null, stages: null }
  const { tiles, jobs } = repositoryCoverage(window, coarseKm, saved)
  return { ...base, reason, tiles, jobs, stages: browser && jobs ? repositoryStages(jobs) : null }
}
