import type { DryCoreConfig } from './dryCore'
import type { createT21SpectralTables } from './spectralTransform'
import { advanceStockLandColumn, stockLandExchange, stockLandSnowWaterLimitKgPerM2, stockSoilLayerCount, type StockLandColumn } from './stockLandColumn'
import { createStockOceanIce, type StockOceanIceState } from './stockOceanIce'
import { createStockRiverTransport, createStockRunoffRouting } from './stockRunoff'
import { stockOceanExchange, type StockSurfaceSnapshot } from './stockSurfaceExchange'

export interface StockSurfaceState {
  readonly land: readonly (StockLandColumn | undefined)[]
  readonly ocean: StockOceanIceState
  readonly riverWaterKgPerM2: Float64Array
  readonly exchange: readonly StockSurfaceSnapshot[]
  readonly gpuThermalState?: {
    readonly landFractionK: Float64Array
    readonly oceanMixedFractionK: Float64Array
  }
}

export type StockSurfaceGrid = ReturnType<typeof createT21SpectralTables>['grid']

export interface StockSurfaceConfig {
  readonly landMask: Uint8Array
  readonly glacierFraction: Float64Array
  readonly forestFraction: Float64Array
  readonly routingGeopotentialM2PerS2: Float64Array
  readonly routingFromRestart?: Parameters<typeof createStockRiverTransport>[2]
  readonly mixedLayerDepthM: Float64Array
  readonly soilWaterCapacityKgPerM2: Float64Array
  readonly landRoughnessM: Float64Array
  readonly landOptics: Parameters<typeof stockLandExchange>[5]
  readonly oceanOptics: Parameters<typeof stockOceanExchange>[4]
  readonly landStepS: number
  readonly iceStepS: number
  readonly oceanStepS: number
}

export interface StockSurfaceHandoff {
  readonly pressurePa: Float64Array
  readonly netSurfaceHeatWPerM2: Float64Array
  readonly stressPa: Float64Array
  readonly evaporationKgPerM2PerS: Float64Array
  readonly convectiveKgPerM2PerS: Float64Array
  readonly stratiformKgPerM2PerS: Float64Array
  readonly snowfallKgPerM2PerS: Float64Array
}

type OceanFluxes = Pick<StockSurfaceHandoff, 'netSurfaceHeatWPerM2' | 'snowfallKgPerM2PerS'>

/** Compose the configured land, river and ocean-ice reservoirs and their atmospheric boundaries. */
export function createStockSurfaceStep(grid: StockSurfaceGrid, atmosphere: Pick<DryCoreConfig,
  'gravityMPerS2' | 'gasConstantJPerKgK' | 'radiusM' | 'referencePressurePa'>, config: StockSurfaceConfig) {
  const { landMask, glacierFraction, forestFraction, soilWaterCapacityKgPerM2, landRoughnessM, landOptics, landStepS } = config
  if ([landMask, glacierFraction, forestFraction, soilWaterCapacityKgPerM2, landRoughnessM, config.routingGeopotentialM2PerS2]
    .some(field => field.length !== grid.points) || !(landStepS > 0 && Number.isFinite(landStepS))) {
    throw new RangeError('Invalid stock land surface geometry or clock')
  }
  /** Allocate a zeroed field on the horizontal grid. */
  const field = () => new Float64Array(grid.points)
  /** Allocate a uniform field on the horizontal grid. */
  const filled = (value: number) => field().fill(value)
  const weights = Float64Array.from(landMask, (_, point) => grid.latitudeWeights[Math.floor(point / grid.longitudesRad.length)])
  const oceanConfig = { landMask, weights, mixedLayerDepthM: config.mixedLayerDepthM, iceStepS: config.iceStepS, oceanStepS: config.oceanStepS }
  const oceanModel = createStockOceanIce(oceanConfig)
  const runoff = landMask.every(value => value === 1) ? undefined : config.routingFromRestart
    ? createStockRiverTransport(grid, landMask, config.routingFromRestart)
    : createStockRunoffRouting(grid, atmosphere.radiusM, landMask, config.routingGeopotentialM2PerS2)

  /** Translate the updated surface reservoirs into the next atmospheric boundary fields. */
  function surfaceSnapshot(land: StockSurfaceState['land'], ocean: StockOceanIceState, pressurePa: Float64Array, stressPa: Float64Array,
    previous?: StockSurfaceState['exchange']) {
    return land.map((column, point) => column
      ? stockLandExchange(column, pressurePa[point], atmosphere.gasConstantJPerKgK, soilWaterCapacityKgPerM2[point],
        landRoughnessM[point], landOptics, { forestFraction: forestFraction[point], permanentGlacier: glacierFraction[point] > 0.5,
          previousWetness: previous?.[point].wetness })
      : stockOceanExchange(ocean.atmosphereIceFraction[point], ocean.skinTemperatureK[point], pressurePa[point], stressPa[point], config.oceanOptics, atmosphere))
  }

  /** Seed the land and ocean reservoirs and prepare the first atmospheric exchange state. */
  function initialize(landTemperatureK: number, oceanTemperatureK: number, initialExchangePressurePa = atmosphere.referencePressurePa): StockSurfaceState {
    const land = Array.from(landMask, (isLand, point) => isLand
      ? { skinTemperatureK: landTemperatureK, soilTemperatureK: new Float64Array(stockSoilLayerCount).fill(landTemperatureK),
        soilWaterKgPerM2: 0, snowWaterKgPerM2: glacierFraction[point] > 0.5 ? stockLandSnowWaterLimitKgPerM2 : 0 } : undefined)
    const ocean = { skinTemperatureK: filled(oceanTemperatureK), mixedLayerTemperatureK: filled(oceanTemperatureK), thicknessM: field(),
      compactness: field(), atmosphereIceFraction: field(), snowWaterKgPerM2: field(), pendingHeatToIceWPerM2: field() }
    return { land, ocean, riverWaterKgPerM2: field(), exchange: surfaceSnapshot(land, ocean, filled(initialExchangePressurePa), field()) }
  }

  /** Apply the surface forcing and route water while advancing the land, ice and ocean stores. */
  function advance(before: StockSurfaceState, forcing: StockSurfaceHandoff, phase?: {
    readonly landStepS: number; readonly oceanForcing: OceanFluxes | false
  }) {
    if (before.land.length !== grid.points || before.riverWaterKgPerM2.length !== grid.points || before.exchange.length !== grid.points
      || Object.values(forcing).some(values => values.length !== grid.points)) throw new RangeError('Incomplete stock surface handoff')
    const runoffFromSoilKgPerM2 = field()
    const landSnowMeltKgPerM2 = field()
    const glacierHeatRemovedJPerM2 = field()
    let maximumLandHeatResidualJPerM2 = 0
    const surfaceStepS = phase?.landStepS ?? landStepS
    const land = before.land.map((column, point) => {
      if (Boolean(column) !== Boolean(landMask[point])) throw new RangeError('Stock land reservoir does not match the land mask')
      if (!column) return undefined
      const result = advanceStockLandColumn(column, { stepS: surfaceStepS, netHeatWPerM2: forcing.netSurfaceHeatWPerM2[point],
        evaporationKgPerM2S: forcing.evaporationKgPerM2PerS[point], snowfallKgPerM2S: forcing.snowfallKgPerM2PerS[point],
        totalPrecipitationKgPerM2S: forcing.convectiveKgPerM2PerS[point] + forcing.stratiformKgPerM2PerS[point] },
      soilWaterCapacityKgPerM2[point], glacierFraction[point])
      runoffFromSoilKgPerM2[point] = result.runoffKgPerM2
      landSnowMeltKgPerM2[point] = result.meltKgPerM2
      glacierHeatRemovedJPerM2[point] = result.glacierHeatRemovedJPerM2
      maximumLandHeatResidualJPerM2 = Math.max(maximumLandHeatResidualJPerM2, Math.abs(result.heatResidualJPerM2))
      return result.column
    })
    const routed = runoff?.advance(before.riverWaterKgPerM2, runoffFromSoilKgPerM2, surfaceStepS) ?? {
      riverWaterKgPerM2: before.riverWaterKgPerM2.map((value, point) => value + runoffFromSoilKgPerM2[point]), oceanRunoffKgPerM2: field(),
    }
    const ocean = phase?.oceanForcing === false ? undefined : oceanModel.advance(before.ocean, phase?.oceanForcing ?? forcing)
    const oceanState = ocean?.state ?? before.ocean
    return { state: { land, ocean: oceanState, riverWaterKgPerM2: routed.riverWaterKgPerM2,
      exchange: surfaceSnapshot(land, oceanState, forcing.pressurePa, forcing.stressPa, before.exchange) },
    landSnowMeltKgPerM2, runoffFromSoilKgPerM2, oceanRunoffKgPerM2: routed.oceanRunoffKgPerM2, ocean,
    maximumLandHeatResidualJPerM2, glacierHeatRemovedJPerM2 }
  }

  return { initialize, advance, oceanConfig, gpuConfig: { ...config, weights, runoff },
    steps: { landStepS, iceStepS: config.iceStepS, oceanStepS: config.oceanStepS } }
}
