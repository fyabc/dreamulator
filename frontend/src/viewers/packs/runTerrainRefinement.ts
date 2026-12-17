import type { TerrainJob, TerrainReply, TerrainRequest } from '../../workers/terrainRefinement.worker'
import type { TerrainProgress, TerrainRefinementResult } from './terrainRefinement'
import type { WebGpuDevice } from '../../compute/webGpuDevice'
import { chooseTerrainBatch, rememberTerrainBatch, terrainBatchProfileKey } from './terrainBatch'

type Report = (progress: TerrainProgress) => void

function runInWorker(job: TerrainJob, signal: AbortSignal, report: Report) {
  let worker: Worker
  try {
    worker = new Worker(new URL('../../workers/terrainRefinement.worker.ts', import.meta.url), { type: 'module' })
  } catch {
    return Promise.resolve(null)
  }
  let cancel: () => void
  return new Promise<TerrainRefinementResult | null>((resolve, reject) => {
    cancel = () => reject(signal.reason)
    worker.onmessage = ({ data }: MessageEvent<TerrainReply>) => {
      if (data.kind === 'progress') report(data.progress)
      else if (data.kind === 'result') resolve(data.result)
      else if (data.kind === 'unavailable') resolve(null)
      else if (data.kind === 'deviceLost') reject(new DOMException(data.message, 'WebGpuDeviceLostError'))
      else reject(new Error(data.message))
    }
    worker.onerror = (event) => reject(new Error(event.message || 'Unable to start the terrain worker'))
    worker.onmessageerror = () => reject(new Error('Unable to read the terrain worker result'))
    signal.addEventListener('abort', cancel, { once: true })
    worker.postMessage({ kind: 'run', job } satisfies TerrainRequest)
  }).finally(() => {
    signal.removeEventListener('abort', cancel)
    worker.terminate()
  })
}

export async function runTerrainRefinement(job: TerrainJob, gpu: WebGpuDevice, signal: AbortSignal, report: Report) {
  signal.throwIfAborted()
  const profile = job.latentBatchSize === undefined && terrainBatchProfileKey(job.hash, gpu.adapter)
  const latentBatchSize = job.latentBatchSize ?? (profile ? chooseTerrainBatch(profile) : 1)
  let runningLatent = false
  const reportProgress: Report = (progress) => {
    runningLatent = progress.stage === 'base' && (progress.phase === 'compile' || progress.phase === 'tiles')
    report(progress)
  }
  try {
    let result = await runInWorker({ ...job, latentBatchSize }, signal, reportProgress)
    signal.throwIfAborted()
    if (!result) {
      const { refineTerrain } = await import('./terrainRefinement')
      signal.throwIfAborted()
      result = await refineTerrain(new URL(job.base), job.hash, gpu, job.raster, job.spanKm, job.sea, job.recipe,
        signal, reportProgress, undefined, job.conditioning, job.coarseKm, job.origin, job.spanKmY, latentBatchSize, job.repositoryTile)
    }
    signal.throwIfAborted()
    if (profile && result.latentMsPerTile !== undefined) {
      rememberTerrainBatch(profile, result.latentBatchSize, result.latentMsPerTile)
    }
    return result
  } catch (error) {
    if (profile && runningLatent && !signal.aborted) {
      rememberTerrainBatch(profile, latentBatchSize, null)
    }
    throw error
  }
}
