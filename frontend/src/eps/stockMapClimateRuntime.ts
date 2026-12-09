import type { EpsLiveFrame, EpsLiveRun, EpsMonthlyFrame } from '../playground/epsLiveClimate'
import { stellarSynchronizationBlocker } from '../api/climateSupport'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { epsCo2MassFraction } from './mapForcing'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform } from './spectralTransform'
import { regridEpsSurface, type EpsMapInput } from './mapSurface'
import { createT21WebGpuTransform } from './spectralWebGpu'
import { createStockRestAtmosphere } from './stockColdStart'
import { prepareStockComparisonRun } from './stockCoupledProbe'
import { createStockAdiabaticWebGpu } from './stockAdiabaticWebGpu'
import { stockGpuMaxBatchSteps } from './stockColumnWebGpu'
import { createStockColumnWebGpu } from './stockLongwaveWebGpu'
import { createStockSurfaceWebGpu } from './stockSurfaceWebGpu'
import { createStockCoupledWebGpu } from './stockCoupledWebGpu'
import { stockMapDate, stockMapMonthAt, type StockMapMonth } from './stockMapCalendar'
import { createStockMapMonthlyWebGpu } from './stockMapMonthlyWebGpu'
import type { StockMapClimateReply } from './stockMapClimate.worker'

const secondsPerStep = 900
const secondsPerDay = 86_400

/** Regrid the active world's surface and prepare the stock cold start. */
async function prepareMapClimate({ surface: source, radiusM, gravityMPerS2, forcing }: EpsMapInput) {
  if (![radiusM, gravityMPerS2].every(value => Number.isFinite(value) && value > 0)) {
    throw new RangeError('EPS requires a positive radius and surface gravity')
  }
  const rotationPeriodS = forcing.rotationPeriodDays * secondsPerDay
  const stepsPerSolarDay = Math.round(rotationPeriodS / secondsPerStep)
  const stepsPerOrbit = Math.round(forcing.orbitalPeriodDays * secondsPerDay / secondsPerStep)
  const geometry = { ...HELD_SUAREZ_CONFIG, radiusM, gravityMPerS2,
    rotationRadPerS: 2 * Math.PI / rotationPeriodS, referencePressurePa: forcing.seaLevelPressurePa }
  const transform = createT21SpectralTransform(radiusM)
  const { mask, elevationM } = regridEpsSurface(source, transform.grid)
  const raw = elevationM.map(value => value * gravityMPerS2)
  const terrain = transform.synthesize(transform.analyze(raw))
  const parameters = createStockRestAtmosphere(geometry, terrain).parameters
  const zero = Array.from(mask, () => 0)
  const oceanOptics = { openWater: [0.1, 0.1], iceAt273K: [0.45, 0.45], maximumIce: [0.75, 0.75] }
  const landOptics = { bare: [0.2, 0.2], coldSnow: [0.8, 0.8], meltingSnow: [0.4, 0.4] }
  const surface = JSON.stringify({ landMask: Array.from(mask), glacierFraction: zero, forestFraction: zero,
    routingGeopotentialM2PerS2: Array.from(raw), spectralGeopotentialM2PerS2: Array.from(terrain),
    soilWaterCapacityKgPerM2: Array.from(mask, land => land * 500),
    mixedLayerDepthM: Array.from(mask, () => 50), landRoughnessM: Array.from(mask, land => land ? 2 : 0.01),
    landOptics, oceanOptics })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(surface))
  const boundarySha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  const manifest = { format: 'dreamulator-eps-seasonal-comparison-v6', boundarySha256,
    ...forcing,
    epochPrimeMeridianRightAscensionDeg: 0, radiusM: parameters.radiusM, referencePressurePa: parameters.referencePressurePa,
    carbonDioxideMassFraction: epsCo2MassFraction(forcing.co2MoleFraction, parameters.gasConstantJPerKgK),
    waterContinuumPerGPerCm2: 0.024, convectiveCloudRainfallDayS: secondsPerDay,
    criticalRelativeHumidityByLayer: Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) =>
      layer === 0 || layer === SIGMA_LAYER_COUNT - 1 ? 0.95 : 0.85),
    shortwaveVisibleFraction: 0.5, shortwaveRayleighSpectralScale: 1, openOceanAlbedo: oceanOptics.openWater[0],
    initialSeaTemperatureK: 288, initialLandTemperatureK: 288, warmLandSnowAlbedo: landOptics.meltingSnow[0],
    coldLandSnowAlbedo: landOptics.coldSnow[0], seaIceAlbedoAt273K: oceanOptics.iceAt273K[0],
    maximumSeaIceAlbedo: oceanOptics.maximumIce[0],
    stockCalendar: { stepS: secondsPerStep, startStep: 0, stepsPerSolarDay, stepsPerOrbit } }
  const clock = { startStep: 0, nominalStepS: secondsPerStep, spectralStepS: rotationPeriodS / stepsPerSolarDay, landStepS: secondsPerStep,
    iceStepS: secondsPerStep, oceanStepS: secondsPerStep }
  const model = await prepareStockComparisonRun({ surface, comparison: JSON.stringify({ format: 'dreamulator-eps-stock-step-v2',
    manifest, clock, parameters, seaLevelPressurePa: geometry.referencePressurePa }) })
  return { model, clock, stepsPerOrbit, landCells: mask.reduce((total, value) => total + value, 0), peakM: Math.max(...elevationM) }
}

/** Initialize the reference cold step followed by resident GPU batches. */
export async function openMapClimate(runId: string, input: EpsMapInput, onError: (error: Error) => void) {
  const { rotationPeriodDays, orbitalPeriodDays } = input.forcing
  const blocker = stellarSynchronizationBlocker(rotationPeriodDays, orbitalPeriodDays) ?? input.forcing.legacyRadiationBlocker
  if (blocker) throw new RangeError(blocker)
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
  if (adapter?.info.isFallbackAdapter !== false) throw new Error('OurWebEPS requires a hardware WebGPU adapter.')
  const { model, clock, stepsPerOrbit, landCells, peakM } = await prepareMapClimate(input)
  const device = await adapter.requestDevice()
  void device.lost.then(info => onError(new Error(info.message || 'The WebGPU device was lost.')))
  device.addEventListener('uncapturederror', event => onError(new Error(event.error.message)))
  const spectral = await createT21WebGpuTransform(device, model.parameters.radiusM, 'stock')
  const initial = (await model.advanceCold(spectral)).first.state
  const atmosphere = await createStockAdiabaticWebGpu(device, model.parameters, model.terrain, 'webgpu')
  const columns = await createStockColumnWebGpu(device, model.grid.points, model.parameters, true)
  const surface = await createStockSurfaceWebGpu(device, model.grid, model.parameters, model.surfaceConfig)
  if (!atmosphere.batched || !columns.batched) throw new Error('OurWebEPS could not initialize GPU batching')
  const batch = createStockCoupledWebGpu(device, clock, initial, atmosphere.batched, columns.batched, surface.batched,
    model.radiationConstants(), model.cloudSettings(), model.landMask, model.sunlight)
  const lowestLayerSpectra = atmosphere.batched.lowestLayerSpectra
  const readbackBuffer = (label: string) => device.createBuffer({
    label,
    size: 3 * model.grid.points * Float32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  })
  const displayReadback = readbackBuffer('EPS current temperature and wind')
  let month = stepsPerOrbit >= 12 ? stockMapMonthAt(0, stepsPerOrbit) : null
  const monthly = month && await createStockMapMonthlyWebGpu(device, lowestLayerSpectra)
  const monthlyReadback = monthly && readbackBuffer('EPS monthly temperature and wind')
  if (monthly) {
    // Preheating does not advance the model clock. Only its first formal step is sampled.
    const encoder = device.createCommandEncoder({ label: 'EPS first formal sample' })
    monthly.encodeSample(encoder)
    device.queue.submit([encoder.finish()])
  }
  let elapsedS = initial.elapsedS
  const { latitudesRad, longitudesRad } = model.grid
  const run: EpsLiveRun = { format: 1, runId, solver: 'eps', solverVersion: 'ourwebeps-stock-map-v2', secondsPerStep,
    grid: { latitudeCentersDeg: Float64Array.from(latitudesRad, value => value * 180 / Math.PI),
      longitudeCount: longitudesRad.length, firstLongitudeDeg: longitudesRad[0] * 180 / Math.PI } }

  const step = () => elapsedS / secondsPerStep

  /** Append the due fields to the same GPU submission as the integration batch. */
  function encodeFrames(encoder: GPUCommandEncoder, capture: boolean, closedMonth: StockMapMonth | null) {
    if (capture) spectral.encodeTemperatureAndWind(encoder, lowestLayerSpectra, displayReadback)
    if (closedMonth && monthlyReadback) monthly?.encodeOutput(encoder, spectral, monthlyReadback)
  }

  /** Copy the display planes to independent arrays before unmapping the staging buffer. */
  async function readFields(buffer: GPUBuffer, samples = 1) {
    await buffer.mapAsync(GPUMapMode.READ)
    try {
      return spectral.readTemperatureAndWind(new Float32Array(buffer.getMappedRange()),
        model.parameters.referenceTemperatureK, samples)
    } finally {
      buffer.unmap()
    }
  }

  const readMonth = (closedMonth: StockMapMonth | null) => closedMonth && monthlyReadback
    ? readFields(monthlyReadback, closedMonth.untilStep - closedMonth.fromStep) : null

  /** Post both products with their own time coordinate and transfer ownership of the fields. */
  function postFields({ temperatureK, windEastMs, windNorthMs }: Awaited<ReturnType<typeof readFields>>,
    closedMonth: StockMapMonth | null = null) {
    const fields = { runId, lowestLayerTemperatureK: temperatureK,
      lowestLayerWindEastMs: windEastMs, lowestLayerWindNorthMs: windNorthMs }
    const frame: EpsLiveFrame | EpsMonthlyFrame = closedMonth
      ? { ...fields, kind: 'monthly', step: closedMonth.untilStep, fromStep: closedMonth.fromStep,
        modelDate: stockMapDate(closedMonth.fromStep, stepsPerOrbit, secondsPerStep) }
      : { ...fields, kind: 'instantaneous', step: step(), modelDate: stockMapDate(step(), stepsPerOrbit, secondsPerStep) }
    const reply: StockMapClimateReply = frame.kind === 'monthly' ? { type: 'month', frame } : { type: 'frame', frame }
    self.postMessage(reply, { transfer: [temperatureK.buffer, windEastMs.buffer, windNorthMs.buffer] })
    if (closedMonth) month = stockMapMonthAt(closedMonth.untilStep, stepsPerOrbit)
  }

  return {
    run, landCells, peakM, forcing: input.forcing,
    device: adapter.info.description || [adapter.info.vendor, adapter.info.architecture].filter(Boolean).join(' ') || 'WebGPU',
    /** Stop batches at model month boundaries so each step enters exactly one window. */
    async advance(withSnapshot: boolean) {
      const steps = Math.min(stockGpuMaxBatchSteps, month ? month.untilStep - step() : Infinity)
      const closedMonth = month && step() + steps === month.untilStep ? month : null
      const [state, fields, means] = await Promise.all([
        batch.advance(steps, steps, withSnapshot || closedMonth
          ? encoder => encodeFrames(encoder, withSnapshot, closedMonth) : undefined, monthly?.encodeSample),
        withSnapshot ? readFields(displayReadback) : null,
        readMonth(closedMonth),
      ])
      elapsedS = state.elapsedS
      if (fields) postFields(fields)
      if (means) postFields(means, closedMonth)
    },
    /** Publish the current boundary separately at startup or when pausing between snapshots. */
    async publish() {
      const encoder = device.createCommandEncoder({ label: 'EPS map snapshot' })
      // A very short first month can finish at the cold-start boundary.
      const closedMonth = month?.untilStep === step() ? month : null
      encodeFrames(encoder, true, closedMonth)
      device.queue.submit([encoder.finish()])
      const [fields, means] = await Promise.all([readFields(displayReadback), readMonth(closedMonth)])
      postFields(fields)
      if (means) postFields(means, closedMonth)
    },
  }
}
