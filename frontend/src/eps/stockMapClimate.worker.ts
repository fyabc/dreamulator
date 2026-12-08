import type { EpsLiveFrame, EpsLiveRun } from '../playground/epsLiveClimate'
import { stellarSynchronizationBlocker } from '../api/climateSupport'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { epsCo2MassFraction, type EpsMapForcing } from './mapForcing'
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

export type StockMapClimateCommand = { type: 'start'; runId: string; input: EpsMapInput } | { type: 'pause' | 'resume' }
export type StockMapClimateReply =
  | { type: 'ready'; run: EpsLiveRun; device: string; landCells: number; peakM: number; forcing: EpsMapForcing }
  | { type: 'frame'; frame: EpsLiveFrame }
  | { type: 'paused' }
  | { type: 'error'; message: string }

const secondsPerStep = 900
const secondsPerDay = 86_400
const snapshotIntervalMs = 100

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

/** Divide each elapsed stellar orbit into twelve model months with 24-hour days. */
function modelDate(step: number, stepsPerOrbit: number) {
  const months = Math.floor(step * 12 / stepsPerOrbit)
  const elapsed = (step - Math.ceil(months * stepsPerOrbit / 12)) * secondsPerStep
  return { year: Math.floor(months / 12) + 1, month: months % 12 + 1,
    day: Math.floor(elapsed / secondsPerDay) + 1, hour: Math.floor(elapsed % secondsPerDay / 3600),
    minute: Math.floor(elapsed % 3600 / 60) }
}

/** Report initialization or integration errors to the host, which terminates the Worker. */
function fail(error: unknown) {
  const reply: StockMapClimateReply = { type: 'error', message: error instanceof Error ? error.message : String(error) }
  self.postMessage(reply)
}

/** Initialize the reference cold step followed by resident GPU batches. */
async function openMapClimate(runId: string, input: EpsMapInput) {
  const { rotationPeriodDays, orbitalPeriodDays } = input.forcing
  const blocker = stellarSynchronizationBlocker(rotationPeriodDays, orbitalPeriodDays) ?? input.forcing.legacyRadiationBlocker
  if (blocker) throw new RangeError(blocker)
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
  if (adapter?.info.isFallbackAdapter !== false) throw new Error('OurWebEPS requires a hardware WebGPU adapter.')
  const { model, clock, stepsPerOrbit, landCells, peakM } = await prepareMapClimate(input)
  const device = await adapter.requestDevice()
  void device.lost.then(info => fail(new Error(info.message || 'The WebGPU device was lost.')))
  const spectral = await createT21WebGpuTransform(device, model.parameters.radiusM, 'stock')
  let state = (await model.advanceCold(spectral)).first.state
  const atmosphere = await createStockAdiabaticWebGpu(device, model.parameters, model.terrain, 'webgpu')
  const columns = await createStockColumnWebGpu(device, model.grid.points, model.parameters, true)
  const surface = await createStockSurfaceWebGpu(device, model.grid, model.parameters, model.surfaceConfig)
  if (!atmosphere.batched || !columns.batched) throw new Error('OurWebEPS could not initialize GPU batching')
  const batch = createStockCoupledWebGpu(device, clock, state, atmosphere.batched, columns.batched, surface.batched,
    model.radiationConstants(), model.cloudSettings(), model.landMask, model.sunlight)
  const { latitudesRad, longitudesRad } = model.grid
  const run: EpsLiveRun = { format: 1, runId, solver: 'eps', solverVersion: 'ourwebeps-stock-map-v2', secondsPerStep,
    grid: { latitudeCentersDeg: Float64Array.from(latitudesRad, value => value * 180 / Math.PI),
      longitudeCount: longitudesRad.length, firstLongitudeDeg: longitudesRad[0] * 180 / Math.PI } }
  return {
    run, landCells, peakM, forcing: input.forcing,
    device: adapter.info.description || [adapter.info.vendor, adapter.info.architecture].filter(Boolean).join(' ') || 'WebGPU',
    /** Advance one bounded group of model steps independent of the display. */
    async advance() {
      state = await batch.advance(stockGpuMaxBatchSteps)
    },
    /** Reconstruct and publish the most recent temperature and wind snapshot. */
    async publish() {
      const { temperatureAnomalyK, vorticity, divergence } = state.atmosphere.dry.current.layers[SIGMA_LAYER_COUNT - 1]
      const fields = await spectral.batch({ synthesize: [[temperatureAnomalyK]], windFromVorticityDivergence: [[vorticity, divergence]] })
      const wind = fields.windFromVorticityDivergence[0]
      const lowestLayerTemperatureK = Float32Array.from(fields.synthesize[0], value => value + model.parameters.referenceTemperatureK)
      const lowestLayerWindEastMs = Float32Array.from(wind.east)
      const lowestLayerWindNorthMs = Float32Array.from(wind.north)
      const step = state.elapsedS / secondsPerStep
      const frame: EpsLiveFrame = { kind: 'instantaneous', runId, step,
        modelDate: modelDate(step, stepsPerOrbit), lowestLayerTemperatureK, lowestLayerWindEastMs, lowestLayerWindNorthMs }
      const reply: StockMapClimateReply = { type: 'frame', frame }
      self.postMessage(reply, { transfer: [lowestLayerTemperatureK.buffer, lowestLayerWindEastMs.buffer, lowestLayerWindNorthMs.buffer] })
    },
  }
}

let climate: Awaited<ReturnType<typeof openMapClimate>> | undefined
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
    await climate.advance()
    if (!running || performance.now() - lastSnapshotMs >= snapshotIntervalMs) {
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
      climate = await openMapClimate(data.runId, data.input)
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
