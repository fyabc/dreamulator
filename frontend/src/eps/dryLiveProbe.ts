import type { DryLiveCommand, DryLiveFrame, DryLiveReply } from './dryLive.worker'
import { createT21DryCore } from './dryCore'
import { HELD_SUAREZ_CONFIG, HELD_SUAREZ_DECAY_S, heldSuarezInitialState } from './heldSuarez'

const frameLimits = {
  surfacePressurePa: 0.01, lowestLayerTemperatureK: 0.00012,
  lowestLayerWindEastMs: 0.00011, lowestLayerWindNorthMs: 0.00011,
}
const fieldNames = Object.keys(frameLimits) as (keyof typeof frameLimits)[]

/** Exercise the dry live Worker's initialization, stepping and shutdown protocol. */
export async function exerciseDryLiveWorker({ hardware, software }: { hardware: boolean; software: boolean }) {
  const stepS = 900
  const steps = 16
  const worker = new Worker(new URL('./dryLive.worker.ts', import.meta.url), { type: 'module' })
  let requestId = 0
  /** Send one command and await the response for its request ID, with a timeout. */
  function request(command: DryLiveCommand) {
    return new Promise<DryLiveReply>((done, fail) => {
      const id = ++requestId
      const timer = setTimeout(() => fail(new Error(`Dry EPS Worker timed out on ${command.kind}`)), 30_000)
      /** Reject the outstanding request when the Worker fails. */
      worker.onerror = event => { clearTimeout(timer); fail(new Error(event.message)) }
      /** Reject the outstanding request when its reply cannot be decoded. */
      worker.onmessageerror = () => { clearTimeout(timer); fail(new Error('Cannot decode dry EPS Worker reply')) }
      /** Check the reply ID and resolve or reject the pending request. */
      worker.onmessage = ({ data }: MessageEvent<DryLiveReply>) => {
        clearTimeout(timer)
        if (data.id !== id) fail(new Error('Unexpected dry EPS Worker reply ID'))
        else if (data.kind === 'error') fail(new Error(data.message))
        else done(data)
      }
      worker.postMessage({ ...command, id })
    })
  }

  /** Validate the preview frame's fields, sigma coordinate and integration time. */
  function checkFrame(frame: DryLiveFrame, step: number) {
    if (frame.step !== step || frame.elapsedModelS !== step * stepS || !(Math.abs(frame.lowestLayerSigma - 0.95) < 1e-12)
      || !fieldNames.every(name => frame[name] instanceof Float32Array && frame[name].length === 2048
        && frame[name].every(Number.isFinite))) throw new Error(`Invalid dry EPS frame at step ${step}`)
  }

  try {
    const begin = performance.now()
    const initial = await request({ kind: 'start', stepS, hardware, software })
    const startupMs = performance.now() - begin
    if (initial.kind !== 'started') throw new Error('Dry EPS Worker did not start')
    const { latitudeCentersDeg, longitudeCount, firstLongitudeDeg } = initial.grid
    if (latitudeCentersDeg.length !== 32 || longitudeCount !== 64 || firstLongitudeDeg !== 0
      || !latitudeCentersDeg.every((value, index) => Number.isFinite(value) && (index === 0 || value < latitudeCentersDeg[index - 1]))) {
      throw new Error('Wrong dry EPS live grid')
    }
    checkFrame(initial.frame, 0)
    const stepRoundTripMs = []
    let last = initial.frame
    for (let step = 1; step <= steps; step++) {
      const requestedAt = performance.now()
      const next = await request({ kind: 'advance' })
      stepRoundTripMs.push(performance.now() - requestedAt)
      if (next.kind !== 'frame') throw new Error('Missing dry EPS frame')
      checkFrame(next.frame, step)
      last = next.frame
      if (step === 4) {
        await new Promise(done => setTimeout(done, 200))
        const paused = await request({ kind: 'read' })
        if (paused.kind !== 'frame') throw new Error('Missing paused dry EPS frame')
        checkFrame(paused.frame, step)
        if (!fieldNames.every(name => paused.frame[name].every((value, index) => Object.is(value, last[name][index])))) {
          throw new Error('Dry EPS Worker changed state without a step request')
        }
      }
    }
    if ((await request({ kind: 'close' })).kind !== 'closed') throw new Error('Dry EPS Worker did not close')

    const core = createT21DryCore(HELD_SUAREZ_CONFIG, { heldSuarez: true, diffusionEfoldingS: HELD_SUAREZ_DECAY_S })
    let state = heldSuarezInitialState(core)
    for (let step = 0; step < steps; step++) state = core.stepSemiImplicit(state, stepS)
    const expected = core.readGrid(state)
    const lowest = expected.layers[expected.layers.length - 1]
    const reference = {
      surfacePressurePa: expected.surfacePressurePa, lowestLayerTemperatureK: lowest.temperatureK,
      lowestLayerWindEastMs: lowest.windMPerS.east, lowestLayerWindNorthMs: lowest.windMPerS.north,
    }
    const maximumAbsoluteError = Object.fromEntries(fieldNames.map(name => {
      const values = last[name]
      const error = values.reduce((maximum, value, index) => Math.max(maximum, Math.abs(value - reference[name][index])), 0)
      if (!(error <= frameLimits[name])) throw new Error(`Dry EPS live ${name} error ${error} exceeds ${frameLimits[name]}`)
      return [name, error]
    }))
    return { adapter: initial.adapter, stepS, steps, elapsedModelS: last.elapsedModelS,
      pauseExact: true, startupMs, stepRoundTripMs, maximumAbsoluteError, frameLimits,
      frameBytes: fieldNames.reduce((sum, name) => sum + last[name].byteLength, 0) }
  } finally {
    worker.terminate()
  }
}
