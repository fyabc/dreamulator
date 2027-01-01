import type { HardwareGpu } from '../../compute/webGpuDevice'
import { makeGlobalGrid } from '../../td-core/tdGeometry.ts'
import { repositoryCoverage } from '../../td-core/tdSelection.ts'
import { repositoryTilePlan, repositoryWindowSize, type RepositoryTile } from '../../td-core/tdWindow.ts'
import { recipe as gridRecipe } from '../../td-core/tdRecipe.ts'
import { browserTileBytes, browserTileId, browserTileScope, listBrowserRefinementTiles, putBrowserRefinementTile,
  refinementWindowSpec, sampleBrowserRefinementTiles, type BrowserRepositoryTile } from './browserRefinementTiles'
import { fetchWorldTerrainInput, sampleWorldTerrain } from './loadWorldTerrainConditions'
import { runTerrainRefinement } from './runTerrainRefinement'
import { chooseTerrainBatch, rememberTerrainBatch, terrainBatchProfileKey } from './terrainBatch'
import type { TerrainProgress } from './terrainRefinement'
import type { BrowserTerrainJob, BrowserTerrainResult } from './useBrowserTerrainRun'
import type { prepareWorldRepositoryTile } from './worldTerrainSource'

export async function runBrowserRepository(job: BrowserTerrainJob, gpu: HardwareGpu, base: string, hash: string,
  coarseKm: number, signal: AbortSignal, report: (state: TerrainProgress) => void): Promise<BrowserTerrainResult> {
  const selection = job.repository!
  const { api } = await import('../../api/client')
  const plan = await api.getBuildPlan(selection.world, selection.branch)
  if (plan?.build_origin?.protected_operations?.includes('region')) throw new Error('region_write_protected')
  const tier = job.tier ?? '90m'
  const { window } = selection
  const spec = refinementWindowSpec(window)
  const input = await fetchWorldTerrainInput(selection, signal)
  if (!input) throw new Error('Missing world TD source for repository tiles')
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input.bytes))
  const signatureInput = new TextEncoder().encode(JSON.stringify([
    'browser-repository-v1', Array.from(digest), hash, gridRecipe, job.recipe, job.sea, window.radiusKm,
  ]))
  const signature = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', signatureInput)),
    byte => byte.toString(16).padStart(2, '0')).join('')
  const scope = browserTileScope(selection)
  const saved = new Map((await listBrowserRefinementTiles(selection)).map(tile => [tile.id, tile]))
  const reusable = Array.from(saved.values()).filter(tile => tile.tier === tier && tile.signature === signature &&
    tile.data.size === browserTileBytes && tile.id === browserTileId(selection, tier, tile))
  const coverage = repositoryCoverage(spec, coarseKm, reusable)
  const identify = (tile: RepositoryTile) => ({ tile, id: browserTileId(selection, tier, tile) })
  const tiles = coverage.tiles.map(identify)
  const missing = coverage.jobs!.map(identify)
  const charts = makeGlobalGrid(window.radiusKm, coarseKm)
  const profile = terrainBatchProfileKey(hash, gpu.adapter)
  const batch = profile ? chooseTerrainBatch(profile) : 1
  let timePerTile = 0
  let measured = 0
  let latentActive = false
  try {
    for (const [index, { tile, id }] of missing.entries()) {
      const chart = charts.find(({ chartId }) => chartId === tile.chartId)!
      report({ phase: 'prepare', repository: { done: index, total: missing.length } })
      const prepared = await sampleWorldTerrain<ReturnType<typeof prepareWorldRepositoryTile>>(
        { ...input, bytes: input.bytes.slice(0) }, { kind: 'tile', chart, tile, blend: job.recipe.method === 'blend' }, signal)
      const span = repositoryTilePlan(tile).sizeX * coarseKm / gridRecipe.pixelsPerCell
      const result = await runTerrainRefinement({ base, hash, coarseKm, raster: prepared.base, spanKm: span,
        sea: job.sea, recipe: job.recipe, conditioning: prepared.conditioning, latentBatchSize: batch, repositoryTile: tile }, gpu, signal,
      state => {
        latentActive = state.stage === 'base' && (state.phase === 'compile' || state.phase === 'tiles')
        report({ ...state, repository: { done: index, total: missing.length } })
      })
      signal.throwIfAborted()
      const stored: BrowserRepositoryTile = { ...tile, scope, id, tier, radiusKm: window.radiusKm, signature,
        latentBatchSize: result.latentBatchSize, data: new Blob([result.raster.values.slice().buffer]) }
      await putBrowserRefinementTile(stored)
      saved.set(id, stored)
      if (result.latentMsPerTile !== undefined) {
        timePerTile += result.latentMsPerTile
        measured++
      }
    }
  } catch (error) {
    if (profile && latentActive && !signal.aborted) rememberTerrainBatch(profile, batch, null)
    throw error
  }
  if (profile && measured) rememberTerrainBatch(profile, batch, timePerTile / measured)
  signal.throwIfAborted()
  report({ phase: 'finalize', repository: { done: missing.length, total: missing.length } })
  const { nX } = repositoryWindowSize(spec, coarseKm)
  const material = tiles.map(({ id }) => saved.get(id)!)
  const raster = await sampleBrowserRefinementTiles(window, job.raster, tier, material, nX)
  if (!raster) throw new Error('No browser repository tiles cover the selection')
  const usedBatches = new Set(material.map(tile => tile.latentBatchSize))
  return { raster, latentBatchSize: usedBatches.size === 1 ? material[0].latentBatchSize : undefined,
    repository: { generated: missing.length, reused: tiles.length - missing.length } }
}
