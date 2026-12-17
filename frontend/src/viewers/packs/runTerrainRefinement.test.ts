import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerrainJob, TerrainReply } from '../../workers/terrainRefinement.worker'
import { runTerrainRefinement } from './runTerrainRefinement'
import type { WebGpuDevice } from '../../compute/webGpuDevice'
import type { LatentBatchSize } from './terrainBatch'

const job: TerrainJob = {
  base: 'https://example.test/models/', hash: 'test',
  raster: { width: 1, height: 1, values: new Float32Array(1) }, spanKm: 150, sea: 0,
  recipe: { method: 'redraw', seed: 42, residualGain: 1 },
}
const gpu: WebGpuDevice = { adapter: {} as GPUAdapter, kind: 'hardware', name: 'test GPU', alternative: null }
const namedGpu: WebGpuDevice = { ...gpu,
  adapter: { info: { vendor: 'vendor', architecture: 'architecture' } } as GPUAdapter }

function stubStorage() {
  const entries = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  })
}

function stubWorker() {
  const worker = {
    onmessage: null as ((event: { data: TerrainReply }) => void) | null,
    postMessage: vi.fn(),
    terminate: vi.fn(),
  }
  vi.stubGlobal('Worker', class { constructor() { return worker } })
  return worker
}

describe('browser terrain worker lifetime', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('terminates the worker on cancellation even if inference never replies', async () => {
    const worker = stubWorker()
    const controller = new AbortController()
    const task = runTerrainRefinement(job, gpu, controller.signal, vi.fn())
    expect(worker.postMessage).toHaveBeenCalledOnce()
    controller.abort()
    await expect(task).rejects.toBe(controller.signal.reason)
    expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('surfaces a lost device and terminates the worker', async () => {
    const worker = stubWorker()
    const task = runTerrainRefinement(job, gpu, new AbortController().signal, vi.fn())
    worker.onmessage?.({ data: { kind: 'deviceLost', message: 'GPU process disconnected' } })
    await expect(task).rejects.toMatchObject({ name: 'WebGpuDeviceLostError', message: 'GPU process disconnected' })
    expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('learns from successive real jobs and honors a recorded batch', async () => {
    stubStorage()
    const run = async (batch: LatentBatchSize, ms: number, replay = job) => {
      const worker = stubWorker()
      const task = runTerrainRefinement(replay, namedGpu, new AbortController().signal, vi.fn())
      expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
        kind: 'run', job: { ...replay, latentBatchSize: batch },
      })
      worker.onmessage?.({ data: { kind: 'result', result: {
        raster: job.raster, latentBatchSize: batch, latentMsPerTile: ms,
      } } })
      await expect(task).resolves.toMatchObject({ latentBatchSize: batch })
    }
    await run(1, 100)
    await run(2, 70)
    await run(4, 72)
    await run(8, 70)
    await run(2, 70)
    await run(1, 100, { ...job, latentBatchSize: 1 })
    const anotherModel = { ...job, hash: 'another-model' }
    await run(1, 100, anotherModel)
    await run(2, 97, anotherModel)
    await run(4, 98, anotherModel)
    await run(8, 96, anotherModel)
    await run(8, 96, anotherModel)
  })

  it('avoids a batch that failed during latent inference on later jobs', async () => {
    stubStorage()
    const baseline = stubWorker()
    const signal = new AbortController().signal
    const first = runTerrainRefinement(job, namedGpu, signal, vi.fn())
    baseline.onmessage?.({ data: { kind: 'result', result: {
      raster: job.raster, latentBatchSize: 1, latentMsPerTile: 100,
    } } })
    await first

    const trial = stubWorker()
    const second = runTerrainRefinement(job, namedGpu, signal, vi.fn())
    expect(trial.postMessage).toHaveBeenCalledExactlyOnceWith({ kind: 'run', job: { ...job, latentBatchSize: 2 } })
    trial.onmessage?.({ data: { kind: 'progress', progress: { phase: 'tiles', stage: 'base', done: 0, total: 100 } } })
    trial.onmessage?.({ data: { kind: 'deviceLost', message: 'GPU process disconnected' } })
    await expect(second).rejects.toMatchObject({ name: 'WebGpuDeviceLostError' })

    for (const batch of [4, 8, 4] as const) {
      const next = stubWorker()
      const task = runTerrainRefinement(job, namedGpu, signal, vi.fn())
      expect(next.postMessage).toHaveBeenCalledExactlyOnceWith({ kind: 'run', job: { ...job, latentBatchSize: batch } })
      next.onmessage?.({ data: { kind: 'result', result: {
        raster: job.raster, latentBatchSize: batch, latentMsPerTile: batch * 10,
      } } })
      await task
    }
  })
})
