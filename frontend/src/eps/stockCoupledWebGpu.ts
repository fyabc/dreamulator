import { stockGpuMaxBatchSteps } from './stockColumnWebGpu'
import { createStockGpuBatchValidation } from './stockCoupledValidation'
import { stockCoupledStepClock, type StockCoupledClock } from './stockCoupledClock'
import type { StockCoupledState } from './stockCoupledStep'
import type { createStockAdiabaticWebGpu } from './stockAdiabaticWebGpu'
import type { StockGpuCloudHistory, StockGpuLighting, StockGpuRadiationConstants } from './stockColumnWebGpu'
import type { createStockColumnWebGpu } from './stockLongwaveWebGpu'
import type { createStockSurfaceWebGpu } from './stockSurfaceWebGpu'
import type { StockCloudSettings } from './stratiformCloud'

type Atmosphere = NonNullable<Awaited<ReturnType<typeof createStockAdiabaticWebGpu>>['batched']>
type Columns = NonNullable<Awaited<ReturnType<typeof createStockColumnWebGpu>>['batched']>
type Surface = Awaited<ReturnType<typeof createStockSurfaceWebGpu>>['batched']

/** Advance the formal stock climate steps with no host synchronization between steps. */
export function createStockCoupledWebGpu(device: GPUDevice, clock: StockCoupledClock, initial: StockCoupledState,
  atmosphere: Atmosphere, columns: Columns, surface: Surface, radiation: StockGpuRadiationConstants,
  cloudSettings: StockCloudSettings, landMask: Uint8Array, sunlight: (elapsedS: number, stepS: number) => StockGpuLighting) {
  const { spectralSpanS, physicalSpanS } = stockCoupledStepClock(clock, initial.elapsedS)
  const cloudFields: StockGpuCloudHistory = { layerCloudFraction: initial.radiationCloudHistory.layerFraction,
    liquidWaterMassFraction: initial.radiationCloudHistory.liquidMassFraction }
  atmosphere.seed(initial.atmosphere.dry, initial.atmosphere.vapor, spectralSpanS, physicalSpanS)
  surface.seed(initial.surface)
  columns.seed(radiation, cloudFields, landMask, cloudSettings, physicalSpanS, clock.landStepS)
  let elapsedS = initial.elapsedS
  let busy = false
  let failed = false
  let gpuFailure: GPUError | undefined
  device.addEventListener('uncapturederror', event => { gpuFailure ??= event.error })
  const report = { submissions: 0, formalSteps: 0, water: { spectralSourceKgPerM2: 0, repairKgPerM2: 0, filterPairSourceKgPerM2: 0 },
    surface: { netSurfaceHeatJPerM2: 0, netTopHeatJPerM2: 0, evaporationKgPerM2: 0, precipitationKgPerM2: 0, maxRiverResidualKgPerM2: 0,
      maxLandHeatResidualJPerM2: 0, maxMixedHeatResidualJPerM2: 0, maxIceHeatResidualJPerM2: 0, maxIceSnowResidualKgPerM2: 0,
      snowfallKgPerM2: 0, surfaceLatentHeatJPerM2: 0 } }

  type EncodeOutput = (encoder: GPUCommandEncoder) => void
  type WindSample = (offset: number) => EncodeOutput | undefined

  /** Serialize operations that reuse the device's state and staging buffers. */
  async function runGpuOperation<T>(operation: () => Promise<T>) {
    if (busy || failed) throw new Error('Stock GPU batch integrator is unavailable')
    busy = true
    try {
      const result = await operation()
      if (gpuFailure) throw new Error(`Stock GPU batch validation failed: ${gpuFailure.message}`)
      return result
    } catch (error) {
      failed = true
      throw error
    } finally {
      busy = false
    }
  }

  function encodeReadback(encoder: GPUCommandEncoder) {
    atmosphere.encodeReadback(encoder)
    columns.encodeReadback(encoder)
    surface.encodeReadback(encoder)
  }

  async function readFullState(untilS: number) {
    const [air, ground, radiationCloudHistory, budget] = await Promise.all([
      atmosphere.readHistory(), surface.readState(initial.surface.ocean), columns.readClouds(), surface.readBudget(),
    ])
    const state: StockCoupledState = { elapsedS: untilS, atmosphere: air.history, surface: ground, radiationCloudHistory }
    return { state, water: air.water, budget }
  }

  /** Submit bounded windows using the same stepping order for display and diagnostics. */
  function submitSteps(steps: number, batchSize: number, encodeOutput: EncodeOutput,
    encodeSample?: EncodeOutput, windSampleAt?: WindSample) {
    for (let first = 0; first < steps; first += batchSize) {
      const count = Math.min(batchSize, steps - first)
      columns.uploadLighting(Array.from({ length: count }, (_, step) => sunlight(
        elapsedS + (first + step) * clock.nominalStepS, clock.nominalStepS)))
      const encoder = device.createCommandEncoder({ label: 'stock coupled climate batch' })
      if (first === 0) {
        atmosphere.begin(encoder)
        surface.begin(encoder)
      }
      for (let step = 0; step < count; step++) {
        atmosphere.encodeForecast(encoder, windSampleAt?.(first + step))
        columns.encode(encoder, step, atmosphere.forecastView, surface.exchangeView)
        atmosphere.encodeWriteback(encoder, columns.writeback)
        surface.encode(encoder, columns.writeback)
        encodeSample?.(encoder)
      }
      if (first + count === steps) encodeOutput(encoder)
      device.queue.submit([encoder.finish()])
    }
  }

  function windowEnd(steps: number, batchSize: number) {
    if (!Number.isSafeInteger(steps) || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > stockGpuMaxBatchSteps
      || steps < 1 || steps > batchSize * 12) throw new RangeError('Invalid stock GPU batch window')
    const untilS = elapsedS + steps * clock.nominalStepS
    stockCoupledStepClock(clock, untilS)
    return untilS
  }

  let validation: ReturnType<typeof createStockGpuBatchValidation> | undefined
  return {
    report,
    get elapsedS() { return elapsedS },
    /** Advance the reference probe and return its full diagnostic state and budgets. */
    async advance(steps: number, batchSize = steps) {
      const untilS = windowEnd(steps, batchSize)
      return runGpuOperation(async () => {
        submitSteps(steps, batchSize, encodeReadback)
        const { state, water, budget } = await readFullState(untilS)
        for (const key of Object.keys(report.water) as (keyof typeof report.water)[]) report.water[key] += water[key]
        for (const key of Object.keys(report.surface) as (keyof typeof report.surface)[]) {
          report.surface[key] = key.startsWith('max') ? Math.max(report.surface[key], budget[key]) : report.surface[key] + budget[key]
        }
        elapsedS = untilS
        report.submissions += Math.ceil(steps / batchSize)
        report.formalSteps += steps
        return state
      })
    },
    /** Keep the full state on the device and read the batch's small validation result. */
    async advanceResident(steps: number, encodeOutput: EncodeOutput, encodeSample?: EncodeOutput, windSampleAt?: WindSample) {
      const untilS = windowEnd(steps, steps)
      return runGpuOperation(async () => {
        const checks = validation ??= createStockGpuBatchValidation(device, [...atmosphere.checks, ...columns.checks, ...surface.checks])
        submitSteps(steps, steps, encoder => {
          checks.encode(encoder)
          encodeOutput(encoder)
        }, encodeSample, windSampleAt)
        await checks.read()
        elapsedS = untilS
      })
    },
    /** Read the full state at an already committed step without advancing the model. */
    async checkpoint() {
      return runGpuOperation(async () => {
        if (elapsedS === initial.elapsedS) return initial
        const encoder = device.createCommandEncoder({ label: 'stock coupled climate checkpoint' })
        encodeReadback(encoder)
        device.queue.submit([encoder.finish()])
        return (await readFullState(elapsedS)).state
      })
    },
    /** Start a new output window without reinitializing the model or its device buffers. */
    resetBudget() {
      for (const key of Object.keys(report.water) as (keyof typeof report.water)[]) report.water[key] = 0
      for (const key of Object.keys(report.surface) as (keyof typeof report.surface)[]) report.surface[key] = 0
    } }

}
