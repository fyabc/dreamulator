import type { EpsLiveGrid } from '../playground/epsLiveClimate'
import { detectSoftwareWebGpu, detectWebGpu } from '../compute/webGpuDevice'
import { createT21DryCore } from './dryCore'
import { createT21DryWebGpuStepper } from './dryWebGpu'
import { HELD_SUAREZ_CONFIG, HELD_SUAREZ_DECAY_S, heldSuarezInitialState } from './heldSuarez'

export type DryLiveCommand =
  | { kind: 'start'; stepS: number; hardware: boolean; software: boolean }
  | { kind: 'advance' | 'read' | 'close' }

export interface DryLiveFrame {
  readonly step: number
  readonly elapsedModelS: number
  readonly lowestLayerSigma: number
  readonly surfacePressurePa: Float32Array<ArrayBuffer>
  readonly lowestLayerTemperatureK: Float32Array<ArrayBuffer>
  readonly lowestLayerWindEastMs: Float32Array<ArrayBuffer>
  readonly lowestLayerWindNorthMs: Float32Array<ArrayBuffer>
}

interface DryLiveAdapter {
  vendor: string
  architecture: string
  isFallbackAdapter: boolean | undefined
}

export type DryLiveReply = { id: number } & (
  | { kind: 'started'; grid: EpsLiveGrid; adapter: DryLiveAdapter; frame: DryLiveFrame }
  | { kind: 'frame'; frame: DryLiveFrame }
  | { kind: 'closed' }
  | { kind: 'error'; message: string }
)

/** Open the dry preview backend and initialize the state and integration clock. */
async function start({ stepS, hardware, software }: Extract<DryLiveCommand, { kind: 'start' }>) {
  if ((stepS !== 450 && stepS !== 900) || (hardware && software)) throw new RangeError('Invalid T21 dry preview settings')
  const gpu = await (software ? detectSoftwareWebGpu() : detectWebGpu())
  if (!gpu) throw new Error('No WebGPU adapter in the dry EPS Worker')
  const { adapter, kind } = gpu
  const { vendor, architecture } = adapter.info
  const isFallbackAdapter = kind === 'unknown' ? undefined : kind === 'software'
  if ((hardware && isFallbackAdapter !== false) || (software && isFallbackAdapter !== true)) throw new Error('Unexpected WebGPU adapter type')
  const device = await adapter.requestDevice()
  try {
    const core = createT21DryCore(HELD_SUAREZ_CONFIG, { heldSuarez: true, diffusionEfoldingS: HELD_SUAREZ_DECAY_S })
    const stepper = await createT21DryWebGpuStepper(core, device, stepS, { spectralOnGpu: true })
    const { latitudesRad, longitudesRad } = core.transform.grid
    const grid: EpsLiveGrid = {
      latitudeCentersDeg: Float64Array.from(latitudesRad, radians => radians * 180 / Math.PI),
      longitudeCount: longitudesRad.length,
      firstLongitudeDeg: longitudesRad[0] * 180 / Math.PI,
    }
    let state = heldSuarezInitialState(core)
    let step = 0
    return {
      grid,
      adapter: { vendor, architecture, isFallbackAdapter },
      /** Advance the preview by one time step and increment its step counter. */
      async advance() {
        state = await stepper.step(state)
        step++
      },
      /** Package the current lowest-layer and surface diagnostics for the preview frame. */
      read(): DryLiveFrame {
        const fields = core.readGrid(state)
        const lowest = fields.layers[fields.layers.length - 1]
        return {
          step, elapsedModelS: step * stepS, lowestLayerSigma: lowest.sigma,
          surfacePressurePa: Float32Array.from(fields.surfacePressurePa),
          lowestLayerTemperatureK: Float32Array.from(lowest.temperatureK),
          lowestLayerWindEastMs: Float32Array.from(lowest.windMPerS.east),
          lowestLayerWindNorthMs: Float32Array.from(lowest.windMPerS.north),
        }
      },
      /** Release the dry preview's GPU stepper and device. */
      close() {
        stepper.destroy()
        device.destroy()
      },
    }
  } catch (error) {
    device.destroy()
    throw error
  }
}

let run: Awaited<ReturnType<typeof start>> | undefined
let busy = false

/** Post a Worker reply and transfer ownership of any frame buffers. */
function send(reply: DryLiveReply) {
  const transfer = 'frame' in reply ? [reply.frame.surfacePressurePa.buffer, reply.frame.lowestLayerTemperatureK.buffer,
    reply.frame.lowestLayerWindEastMs.buffer, reply.frame.lowestLayerWindNorthMs.buffer] : []
  self.postMessage(reply, { transfer })
}

/** Process a preview command while guarding against overlapping GPU work. */
async function handle(command: DryLiveCommand & { id: number }) {
  const { id, kind } = command
  if (busy) {
    send({ id, kind: 'error', message: 'Dry EPS Worker is busy' })
    return
  }
  busy = true
  try {
    if (kind === 'close') {
      run?.close()
      send({ id, kind: 'closed' })
      self.close()
    } else if (kind === 'start') {
      if (run) throw new Error('Dry EPS Worker has already started')
      run = await start(command)
      send({ id, kind: 'started', grid: run.grid, adapter: run.adapter, frame: run.read() })
    } else {
      if (!run) throw new Error('Dry EPS Worker has not started')
      if (kind === 'advance') await run.advance()
      send({ id, kind: 'frame', frame: run.read() })
    }
  } catch (error) {
    send({ id, kind: 'error', message: String(error) })
  } finally {
    busy = false
  }
}

/** Send the incoming Worker command to the preview dispatcher. */
self.onmessage = ({ data }: MessageEvent<DryLiveCommand & { id: number }>) => { void handle(data) }
