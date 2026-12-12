import type { EpsDisplayTerrain, EpsKoppenYear, EpsLiveFrame, EpsLiveRun, EpsMeanFrame } from '../playground/epsLiveClimate'
import type { EpsMapForcing } from './mapForcing'
import type { EpsMapInput } from './mapSurface'
import type { StockMapCheckpoint } from './stockMapCheckpoint'
import type { EpsBalance } from './stockMapBalance'
import { selectStockSpectralGrid, type StockSpectralResolution } from './stockSpectralGrid'
import { saveEpsCheckpoint } from '../playground/epsCheckpointStore'
import type { GcmInitialization, GcmInitializationStrategy } from './mapInitialization'
import { getWebGpuDevice } from '../compute/webGpuDevice'

export type StockMapClimateCommand = { type: 'start'; runId: string; input: EpsMapInput; resolution: StockSpectralResolution;
  checkpointScope: string; initializationStrategy: GcmInitializationStrategy; restart?: StockMapCheckpoint; persistRestart?: boolean }
  | { type: 'pause' | 'resume' }
  | { type: 'exportClimate'; year: number }
export type StockMapClimateReply =
  | { type: 'ready'; run: EpsLiveRun; terrain: EpsDisplayTerrain; device: string; landCells: number; peakM: number;
      forcing: EpsMapForcing; initialization: GcmInitialization }
  | { type: 'frame'; frame: EpsLiveFrame }
  | { type: 'mean'; frame: EpsMeanFrame }
  | { type: 'paused' }
  | { type: 'checkpointSaved'; step: number; year?: number }
  | { type: 'checkpointWriteError' }
  | { type: 'archiveReady'; year: number }
  | { type: 'koppenYear'; year: EpsKoppenYear }
  | { type: 'balance'; balance: EpsBalance }
  | { type: 'climateArchive'; archive: Blob | null }
  | { type: 'gpuUnavailable'; reason: 'missing' | 'software' | 'unknown' }
  | { type: 'error'; message: string }

const snapshotIntervalMs = 100

/** Report initialization or integration errors to the host, which terminates the Worker. */
function fail(error: unknown) {
  const reply: StockMapClimateReply = { type: 'error', message: error instanceof Error ? error.message : String(error) }
  self.postMessage(reply)
}

let climate: Awaited<ReturnType<typeof import('./stockMapClimateRuntime').openMapClimate>> | undefined
let running = false
let busy = false
let scheduled: ReturnType<typeof setTimeout> | undefined
let lastSnapshotMs = -Infinity
let checkpointScope: string

/** Store the completed year's state in one replacement transaction without pausing the run. */
async function persistCheckpoint(value: StockMapCheckpoint | Promise<StockMapCheckpoint>) {
  try {
    const saved = await saveEpsCheckpoint(checkpointScope, await value)
    self.postMessage({ type: 'checkpointSaved', step: saved.step, year: saved.savedYear } satisfies StockMapClimateReply)
  } catch {
    self.postMessage({ type: 'checkpointWriteError' } satisfies StockMapClimateReply)
  }
}

/** Run one batch at a time and yield to pause messages between batches. */
async function advanceClimate() {
  scheduled = undefined
  if (!climate || !running) return
  busy = true
  try {
    const batchStartedMs = performance.now()
    const capture = batchStartedMs - lastSnapshotMs >= snapshotIntervalMs
    await climate.advance(capture)
    if (climate.completedYear !== null) await persistCheckpoint(climate.checkpoint())
    if (capture) {
      lastSnapshotMs = batchStartedMs
    } else if (!running) {
      await climate.publish()
      lastSnapshotMs = performance.now()
    }
    if (running) scheduled = setTimeout(advanceClimate, 0)
    else self.postMessage({ type: 'paused' } satisfies StockMapClimateReply)
  } catch (error) {
    running = false
    fail(error)
  } finally {
    busy = false
  }
}

/** Start, pause or resume the simulation without depending on render frames. */
self.onmessage = async ({ data }: MessageEvent<StockMapClimateCommand>) => {
  try {
    if (data.type === 'start') {
      const gpu = await getWebGpuDevice()
      if (gpu?.kind !== 'hardware') {
        self.postMessage({ type: 'gpuUnavailable', reason: gpu?.kind ?? 'missing' } satisfies StockMapClimateReply)
        return
      }
      // A fresh Worker owns each grid. Evaluate the solver modules only after selecting it.
      selectStockSpectralGrid(data.resolution)
      checkpointScope = data.checkpointScope
      const { openMapClimate } = await import('./stockMapClimateRuntime')
      climate = await openMapClimate(gpu, data.runId, data.input, data.resolution, fail, data.restart, data.initializationStrategy)
      const reply: StockMapClimateReply = { type: 'ready', run: climate.run, terrain: climate.terrain, device: climate.device, landCells: climate.landCells,
        peakM: climate.peakM, forcing: climate.forcing, initialization: climate.initialization }
      self.postMessage(reply)
      self.postMessage({ type: 'balance', balance: climate.energyBalance() } satisfies StockMapClimateReply)
      for (let slot = 0; slot <= 12; slot++) {
        const frame = climate.climateMean(slot || null)
        if (frame) self.postMessage({ type: 'mean', frame } satisfies StockMapClimateReply)
      }
      if (climate.archiveYear) self.postMessage({ type: 'archiveReady', year: climate.archiveYear } satisfies StockMapClimateReply)
      climate.publishKoppenYear()
      running = !data.restart
      busy = true
      try {
        await climate.publish()
        lastSnapshotMs = performance.now()
        if (data.restart && data.persistRestart) await persistCheckpoint(climate.checkpoint())
        if (!data.restart && climate.completedYear !== null) await persistCheckpoint(climate.checkpoint())
        if (running) scheduled = setTimeout(advanceClimate, 0)
        else self.postMessage({ type: 'paused' } satisfies StockMapClimateReply)
      } finally {
        busy = false
      }
    } else if (data.type === 'pause' && climate && running) {
      running = false
      clearTimeout(scheduled)
      if (!busy) {
        await climate.publish()
        self.postMessage({ type: 'paused' } satisfies StockMapClimateReply)
      }
    } else if (data.type === 'resume' && climate && !running && !busy) {
      running = true
      scheduled = setTimeout(advanceClimate, 0)
    } else if (data.type === 'exportClimate') {
      const archive = climate?.archiveYear === data.year ? climate.exportClimate() : null
      self.postMessage({ type: 'climateArchive', archive } satisfies StockMapClimateReply)
    }
  } catch (error) {
    fail(error)
  }
}
