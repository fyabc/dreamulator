import type { EpsLiveFrame, EpsLiveRun, EpsMonthlyFrame } from '../playground/epsLiveClimate'
import type { EpsMapForcing } from './mapForcing'
import type { EpsMapInput } from './mapSurface'
import { selectStockSpectralGrid, type StockSpectralResolution } from './stockSpectralGrid'

export type StockMapClimateCommand = { type: 'start'; runId: string; input: EpsMapInput; resolution: StockSpectralResolution } | { type: 'pause' | 'resume' }
export type StockMapClimateReply =
  | { type: 'ready'; run: EpsLiveRun; device: string; landCells: number; peakM: number; forcing: EpsMapForcing }
  | { type: 'frame'; frame: EpsLiveFrame }
  | { type: 'month'; frame: EpsMonthlyFrame }
  | { type: 'paused' }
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

/** Run one batch at a time and yield to pause messages between batches. */
async function advanceClimate() {
  scheduled = undefined
  if (!climate || !running) return
  busy = true
  try {
    const batchStartedMs = performance.now()
    const capture = batchStartedMs - lastSnapshotMs >= snapshotIntervalMs
    await climate.advance(capture)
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
      // A fresh Worker owns each grid. Evaluate the solver modules only after selecting it.
      selectStockSpectralGrid(data.resolution)
      const { openMapClimate } = await import('./stockMapClimateRuntime')
      climate = await openMapClimate(data.runId, data.input, fail)
      const reply: StockMapClimateReply = { type: 'ready', run: climate.run, device: climate.device, landCells: climate.landCells,
        peakM: climate.peakM, forcing: climate.forcing }
      self.postMessage(reply)
      await climate.publish()
      lastSnapshotMs = performance.now()
      running = true
      scheduled = setTimeout(advanceClimate, 0)
    } else if (data.type === 'pause' && climate && running) {
      running = false
      clearTimeout(scheduled)
      if (!busy) {
        await climate.publish()
        self.postMessage({ type: 'paused' } satisfies StockMapClimateReply)
      }
    } else if (data.type === 'resume' && climate && !running) {
      running = true
      scheduled = setTimeout(advanceClimate, 0)
    }
  } catch (error) {
    fail(error)
  }
}
