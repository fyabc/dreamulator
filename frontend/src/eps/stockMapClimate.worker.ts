import { continuous, pauseAtYear, validRunPlan, type AutomaticPause, type RunPlan } from './runControl'
import type { EpsDisplayTerrain, EpsKoppenYear, EpsLiveFrame, EpsLiveRun, EpsMeanFrame } from '../playground/epsLiveClimate'
import type { EpsMapForcing } from './mapForcing'
import type { EpsMapInput } from './mapSurface'
import { stockMapCheckpointTimestep, type StockMapCheckpoint } from './stockMapCheckpoint'
import type { EpsBalance } from './stockMapBalance'
import { selectStockSpectralGrid, type StockSpectralResolution } from './stockSpectralGrid'
import { saveEpsCheckpoint } from '../playground/epsCheckpointStore'
import type { GcmInitialization, GcmStart } from './mapInitialization'
import { getWebGpuDevice } from '../compute/webGpuDevice'
import type { StockMapTimestepMinutes } from './stockMapCalendar'

export type StockMapClimateCommand = { type: 'start'; runId: string; input: EpsMapInput; resolution: StockSpectralResolution;
  timestepMinutes: StockMapTimestepMinutes; checkpointScope: string; initializationStrategy: GcmStart; runPlan: RunPlan;
  restart?: StockMapCheckpoint; persistRestart?: boolean }
  | { type: 'pause' }
  | { type: 'resume'; runPlan: RunPlan }
  | { type: 'exportClimate'; year: number }
export type StockMapClimateReply =
  | { type: 'ready'; run: EpsLiveRun; terrain: EpsDisplayTerrain; device: string; landCells: number; peakM: number;
      forcing: EpsMapForcing; initialization: GcmInitialization }
  | { type: 'frame'; frame: EpsLiveFrame }
  | { type: 'mean'; frame: EpsMeanFrame }
  | { type: 'paused'; automatic?: AutomaticPause | null }
  | { type: 'checkpointSaved'; step: number; year?: number }
  | { type: 'checkpointWriteError' }
  | { type: 'archiveReady'; year: number }
  | { type: 'koppenYear'; year: EpsKoppenYear }
  | { type: 'balance'; balance: EpsBalance }
  | { type: 'climateArchive'; archive: Blob | null }
  | { type: 'gpuUnavailable'; reason: 'missing' | 'software' | 'unknown' }
  | { type: 'error'; message: string }

const snapshotIntervalMs = 1000 / 30
const minimumBatchSteps = 4
const maximumBatchSteps = 16

/** Report initialization or integration errors to the host, which terminates the Worker. */
function fail(error: unknown) {
  const reply: StockMapClimateReply = { type: 'error', message: error instanceof Error ? error.message : String(error) }
  self.postMessage(reply)
}

let climate: Awaited<ReturnType<typeof import('./stockMapClimateRuntime').openMapClimate>> | undefined
let running = false
let busy = false
let scheduled: ReturnType<typeof setTimeout> | undefined
let nextSnapshotMs = 0
let batchSteps = maximumBatchSteps
let stepDurationMs: number | undefined
let checkpointScope: string
let runPlan: RunPlan = continuous

/** Store the completed year's state in one replacement transaction without pausing the run. */
async function persistCheckpoint(value: StockMapCheckpoint | Promise<StockMapCheckpoint>) {
  try {
    const saved = await saveEpsCheckpoint(checkpointScope, { ...await value, runPlan })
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
    const capture = batchStartedMs >= nextSnapshotMs
    const steps = await climate.advance(batchSteps, capture)
    if (steps === batchSteps) {
      const observed = (performance.now() - batchStartedMs) / steps
      stepDurationMs = stepDurationMs === undefined ? observed : 0.75 * stepDurationMs + 0.25 * observed
      batchSteps = Math.max(minimumBatchSteps, Math.min(maximumBatchSteps, Math.round(snapshotIntervalMs / stepDurationMs)))
    }
    const year = climate.completedYear
    const automatic = year === null ? null : pauseAtYear(runPlan, year, climate.energyBalance())
    if (automatic) running = false
    if (year !== null) await persistCheckpoint(climate.checkpoint())
    if (capture) {
      // Keep the publication clock through small changes in GPU batch time.
      nextSnapshotMs = Math.max(nextSnapshotMs, batchStartedMs - snapshotIntervalMs / 2) + snapshotIntervalMs
    } else if (!running && year === null) {
      // Year-end batches always publish the final frame during advance().
      await climate.publish()
      nextSnapshotMs = performance.now() + snapshotIntervalMs
    }
    if (running) scheduled = setTimeout(advanceClimate, 0)
    else self.postMessage({ type: 'paused', automatic } satisfies StockMapClimateReply)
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
      runPlan = data.runPlan
      if (!validRunPlan(runPlan)) throw new RangeError('Invalid EPS run plan')
      const { openMapClimate } = await import('./stockMapClimateRuntime')
      const timestep = data.restart ? stockMapCheckpointTimestep(data.restart) : data.timestepMinutes
      climate = await openMapClimate(gpu, data.runId, data.input, data.resolution, timestep, fail, data.restart, data.initializationStrategy)
      batchSteps = maximumBatchSteps
      stepDurationMs = undefined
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
      const automatic = pauseAtYear(runPlan, climate.completedYear, climate.energyBalance())
      running = !data.restart && !automatic
      busy = true
      try {
        await climate.publish()
        nextSnapshotMs = performance.now() + snapshotIntervalMs
        if (data.restart && data.persistRestart) await persistCheckpoint(climate.checkpoint())
        if (!data.restart && climate.completedYear !== null) await persistCheckpoint(climate.checkpoint())
        if (running) scheduled = setTimeout(advanceClimate, 0)
        else self.postMessage({ type: 'paused', automatic } satisfies StockMapClimateReply)
      } finally {
        busy = false
      }
    } else if (data.type === 'pause' && climate && running) {
      running = false
      clearTimeout(scheduled)
      if (!busy) {
        busy = true
        try {
          await climate.publish()
          self.postMessage({ type: 'paused' } satisfies StockMapClimateReply)
        } finally {
          busy = false
        }
      }
    } else if (data.type === 'resume' && climate && !running && !busy) {
      if (!validRunPlan(data.runPlan)) throw new RangeError('Invalid EPS run plan')
      runPlan = data.runPlan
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
