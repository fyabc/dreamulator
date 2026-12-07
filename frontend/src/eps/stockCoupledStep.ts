import type { createT21RadiativeAquaplanet, RadiativeAquaplanetState } from './radiativeAquaplanet'
import type { createT21StockAtmosphereStep, StockAtmosphereHistory } from './stockAtmosphereStep'
import { stockCoupledStepClock, type StockCoupledClock } from './stockCoupledClock'
import type { StockGpuColumnWriteback } from './stockColumnStep'
import type { StockGpuColumnBatch } from './stockColumnWebGpu'
import type { StockRadiationBatch } from './stockRadiation'
import type { StockGpuSurfaceView } from './stockSurfaceExchange'
import type { createStockSurfaceStep, StockSurfaceState } from './stockSurfaceStep'

export interface StockCoupledState {
  readonly atmosphere: StockAtmosphereHistory
  readonly surface: StockSurfaceState
  readonly elapsedS: number
  readonly radiationCloudHistory: NonNullable<RadiativeAquaplanetState['radiationCloudHistory']>
}

type AtmosphereStep = ReturnType<typeof createT21StockAtmosphereStep>
type SurfaceStep = ReturnType<typeof createStockSurfaceStep>
type ColumnPhysics = Pick<ReturnType<typeof createT21RadiativeAquaplanet>,
  'advanceStockColumnPhysics' | 'advanceStockColumnPhysicsWithRadiation' | 'advanceStockColumnPhysicsOnGpu'>
export interface StockGpuSurfaceAdvance {
  readonly advance: (before: StockSurfaceState, forcing: Parameters<SurfaceStep['advance']>[1], gpu?: StockGpuColumnWriteback) => Promise<ReturnType<SurfaceStep['advance']>>
  readonly view: (exchange: StockSurfaceState['exchange']) => StockGpuSurfaceView | undefined
}
type SurfaceHandoff = Parameters<SurfaceStep['advance']>[1]
type OceanFluxes = Pick<SurfaceHandoff, 'netSurfaceHeatWPerM2' | 'snowfallKgPerM2PerS'>

/** Couple the atmospheric predictor, column physics and land-ocean step on a common clock. */
export function createStockCoupledStep(atmosphere: AtmosphereStep, surface: SurfaceStep, column: ColumnPhysics, clock: StockCoupledClock,
  radiationBatch?: StockRadiationBatch, columnBatch?: StockGpuColumnBatch, surfaceAdvance?: StockGpuSurfaceAdvance) {
  const { nominalStepS, landStepS, iceStepS, oceanStepS } = clock
  stockCoupledStepClock(clock, 0)
  if (surface.steps.landStepS !== landStepS || surface.steps.iceStepS !== iceStepS || surface.steps.oceanStepS !== oceanStepS) {
    throw new RangeError('Stock coupled and surface clocks do not match')
  }

  /** Run one stock step or cold-start substep and carry cloud and surface state forward. */
  async function advance(before: StockCoupledState, startup?: { remaining: number; collected: readonly OceanFluxes[] }) {
    const formal = stockCoupledStepClock(clock, before.elapsedS)
    const preheating = (startup?.remaining ?? 0) > 0
    const scale = 2 ** -(startup?.remaining ?? 0)
    const prediction = await atmosphere.predict(before.atmosphere, preheating ? { spectralSpanS: formal.spectralSpanS * scale,
      physicalSpanS: formal.physicalSpanS * scale, filterHistory: false } : formal)
    const columnInputs = [before, nominalStepS, prediction, before.surface.exchange, landStepS * scale] as const
    const columns = columnBatch ? await column.advanceStockColumnPhysicsOnGpu(columnBatch, ...columnInputs, surfaceAdvance?.view(before.surface.exchange))
      : radiationBatch ? await column.advanceStockColumnPhysicsWithRadiation(radiationBatch, ...columnInputs)
        : column.advanceStockColumnPhysics(...columnInputs)
    const forcing = { pressurePa: prediction.adiabaticGrid.surfacePressurePa, ...columns.surface, ...columns.precipitation }
    /** Average the cold-start ocean forcing samples together with the current regular-step flux. */
    const average = (key: keyof OceanFluxes) => {
      const series = startup?.collected ?? []
      return forcing[key].map((value, point) => (series.reduce((sum, flux) => sum + flux[key][point], 0) + value) / (series.length + 1))
    }
    const surfacePhase = startup && { landStepS: landStepS * scale, oceanForcing: preheating ? false as const
      : { netSurfaceHeatWPerM2: average('netSurfaceHeatWPerM2'), snowfallKgPerM2PerS: average('snowfallKgPerM2PerS') } }
    const [updated, ground] = await Promise.all([
      atmosphere.finishColumn(prediction, columns.column),
      !startup && surfaceAdvance ? surfaceAdvance.advance(before.surface, forcing,
        'gpuColumnWriteback' in columns.column ? columns.column.gpuColumnWriteback : undefined)
        : Promise.resolve().then(() => surface.advance(before.surface, forcing, surfacePhase)),
    ])
    const state: StockCoupledState = { atmosphere: updated.history, surface: ground.state, elapsedS: before.elapsedS + (preheating ? 0 : nominalStepS),
      radiationCloudHistory: columns.radiationCloudHistory }
    const energyHandoff = { adiabaticGrid: prediction.adiabaticGrid, specificHumidityKgPerKg: prediction.specificHumidityKgPerKg,
      clock: prediction.clock }
    return { state, air: updated, columns, ground, energyHandoff }
  }

  /** Run the three preheating steps before the first regular coupled step. */
  async function advanceColdStart(initial: StockCoupledState) {
    if (initial.elapsedS !== 0) throw new RangeError('Stock cold preheating requires the initial calendar step')
    const startup = []
    const collected: OceanFluxes[] = []
    let before = initial
    for (const remaining of [3, 2, 1]) {
      const result = await advance(before, { remaining, collected })
      startup.push(result)
      collected.push({ netSurfaceHeatWPerM2: result.columns.surface.netSurfaceHeatWPerM2,
        snowfallKgPerM2PerS: result.columns.precipitation.snowfallKgPerM2PerS })
      before = result.state
    }
    const first = await advance(before, { remaining: 0, collected })
    return { startup, first }
  }

  let advancing = false
  /** Keep each forecast and its writeback together when they share resident buffers. */
  async function withForecastBuffers<Result>(run: () => Promise<Result>) {
    if (advancing) throw new Error('Stock coupled GPU step is already advancing')
    advancing = true
    try {
      return await run()
    } finally {
      advancing = false
    }
  }

  return {
    /** Advance a regular coupled step without the cold-start accumulation. */
    advance: (before: StockCoupledState) => atmosphere.retainsForecastBuffers
      ? withForecastBuffers(() => advance(before)) : advance(before),
    /** Complete all preheating steps before lending the resident buffers to another caller. */
    advanceColdStart: (initial: StockCoupledState) => atmosphere.retainsForecastBuffers
      ? withForecastBuffers(() => advanceColdStart(initial)) : advanceColdStart(initial),
  }
}
