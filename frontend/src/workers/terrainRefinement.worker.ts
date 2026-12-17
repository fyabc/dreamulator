import type { ElevationRaster } from '../viewers/packs/elevationRaster'
import type { TerrainConditionGrid } from '../viewers/packs/terrainConditions'
import { refineTerrain, type TerrainProgress, type TerrainRefinementResult } from '../viewers/packs/terrainRefinement'
import type { TerrainRecipe } from '../viewers/packs/terrainRecommendation'
import type { LatentBatchSize } from '../viewers/packs/terrainBatch'
import type { RepositoryTile } from '../td-core/tdWindow'
import { detectWebGpu } from '../compute/webGpuDevice'

export type TerrainJob = { base: string; hash: string; raster: ElevationRaster; spanKm: number; spanKmY?: number; sea: number; recipe: TerrainRecipe; conditioning?: TerrainConditionGrid; coarseKm?: number; origin?: { row: number; col: number }; latentBatchSize?: LatentBatchSize; repositoryTile?: RepositoryTile }
export type TerrainRequest = { kind: 'run'; job: TerrainJob }
export type TerrainReply = { kind: 'progress'; progress: TerrainProgress } | { kind: 'result'; result: TerrainRefinementResult } |
  { kind: 'unavailable' } | { kind: 'error' | 'deviceLost'; message: string }

const controller = new AbortController()

self.onmessage = async ({ data }: MessageEvent<TerrainRequest>) => {
  try {
    const gpu = await detectWebGpu()
    if (gpu?.kind !== 'hardware') {
      self.postMessage({ kind: 'unavailable' } satisfies TerrainReply)
      return
    }
    const { base, hash, raster, spanKm, spanKmY, sea, recipe, conditioning, coarseKm, origin, latentBatchSize, repositoryTile } = data.job
    const result = await refineTerrain(new URL(base), hash, gpu, raster, spanKm, sea, recipe, controller.signal,
      (progress) => self.postMessage({ kind: 'progress', progress } satisfies TerrainReply),
      (message) => {
        self.postMessage({ kind: 'deviceLost', message } satisfies TerrainReply)
        controller.abort()
      }, conditioning, coarseKm, origin, spanKmY, latentBatchSize, repositoryTile)
    self.postMessage({ kind: 'result', result } satisfies TerrainReply, { transfer: [result.raster.values.buffer] })
  } catch (error) {
    self.postMessage({ kind: 'error', message: error instanceof Error ? error.message : String(error) } satisfies TerrainReply)
  }
}
