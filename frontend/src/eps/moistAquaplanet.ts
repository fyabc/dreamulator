import { mixBoundaryLayerColumn } from './boundaryLayerMixing'
import { adjustDryConvectionColumn } from './dryConvectiveAdjustment'
import { createT21DryCore, type DryCoreConfig, type DryCoreForcing, type DryCoreState } from './dryCore'
import { HELD_SUAREZ_CONFIG, HELD_SUAREZ_DECAY_S, heldSuarezInitialState } from './heldSuarez'
import { diagnoseKuoConvection, type ConvectiveRain, type KuoSupplyPartition } from './kuoConvection'
import { soilEvaporationEfficiency } from './landColumn'
import { adjustColumnSaturation, exchangeSurfaceMoisture, LATENT_HEAT_J_PER_KG, type MoistColumnLayer, saturationMixingRatioKgPerKg, tetensSaturation,
  WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn'
import { createT21MoistTransport, type ClosedAirMassTransfers, type MoistTransportState } from './moistTransport'
import { descendPrecipitation } from './precipitationPhase'
import { mixShallowConvectionColumn } from './shallowConvection'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { exchangeSurfaceSensibleHeat } from './surfaceSensibleHeat'
import { applySurfaceWindStress, seaMomentumExchange, seaScalarTransfer } from './surfaceWindStress'
import { applyVerticalWindMixing } from './verticalWindMixing'

export interface LandMoistBoundary {
  readonly mask: Uint8Array
  readonly roughnessM: Float64Array
  readonly capacityKgPerM2: Float64Array
  readonly soilWaterKgPerM2: Float64Array
  readonly snowWaterKgPerM2: Float64Array
}

export interface AquaplanetProcesses {
  readonly advection: boolean
  readonly moistDynamics?: boolean
  readonly reconstructVerticalVapor?: boolean
  readonly reconstructAllVaporFaces?: boolean
  readonly surfaceExchange: boolean
  readonly stabilityDependentSurfaceScalars?: boolean
  readonly condensation: boolean
  readonly tetensCondensation?: boolean
  readonly surfaceSensibleHeat?: boolean
  readonly boundaryLayerMixing?: boolean | 'stability-dependent'
  readonly verticalMomentumMixing?: boolean
  readonly moistTemperatureRelaxation?: boolean
  readonly surfaceWindStress?: boolean
  readonly cumulusConvection?: boolean
  readonly kuoSupplyPartition?: KuoSupplyPartition
  readonly shallowConvection?: boolean
  readonly dryConvectiveAdjustment?: boolean
  readonly precipitationPhase?: boolean
  readonly precipitationEvaporationFraction?: number
}

export interface MoistAquaplanetState {
  readonly dry: DryCoreState
  readonly moisture: MoistTransportState
  readonly previousSurfaceStressPa?: Float64Array
}

export interface AsyncMoistDynamics {
  readonly stepS: number
  step(state: DryCoreState, vaporMixingRatioKgPerKg?: Float64Array): Promise<DryCoreState>
  stepWithMassTransfers(state: DryCoreState, vaporMixingRatioKgPerKg?: Float64Array): Promise<{
    state: DryCoreState; transfers: ClosedAirMassTransfers
  }>
}

export type AsyncVaporTransport = (before: MoistAquaplanetState, dry: DryCoreState, transfers: ClosedAirMassTransfers, stepS: number) =>
  Promise<{ moisture: MoistTransportState; transportSupplyKgPerM2: Float64Array }>

type DryGrid = ReturnType<ReturnType<typeof createT21DryCore>['readGrid']>
type WetGrid = Omit<DryGrid, 'surfacePressurePa'> & { surfacePressurePa: Float64Array }
type PreRainRadiation = (layerMassKgPerM2: Float64Array) => readonly Float64Array[]
type WetHandoff = 'surface' | 'diffusion' | 'convection' | 'dryAdjustment' | 'condensation' | 'fallout'
type WetHandoffObserver = (handoff: WetHandoff, point: number, column: readonly MoistColumnLayer[]) => void

interface PrescribedWetBoundary {
  readonly surfaceTemperatureK: Float64Array
  readonly seaIceWaterKgPerM2?: Float64Array
  readonly transportSupplyKgPerM2?: Float64Array
  readonly land?: LandMoistBoundary
  readonly grid?: { readonly surfacePressurePa: Float64Array; readonly layers: readonly Omit<WetGrid['layers'][number], 'sigma'>[] }
  readonly preRainRadiativeWarmingK?: readonly Float64Array[]
  readonly observeHandoff?: WetHandoffObserver
}

export const ALL_MOIST_PROCESSES: AquaplanetProcesses = Object.freeze({
  advection: true, surfaceExchange: true, condensation: true,
})

const seaTemperatureWidthRad = 26 * Math.PI / 180
const bottomLayer = SIGMA_LAYER_COUNT - 1
const bottomSigma = SIGMA_CENTERS[bottomLayer]
const mixingRoundoffAllowance = 16 * Number.EPSILON

/** Combine the dry atmosphere with the enabled transport, column physics and surface exchanges. */
export function createT21MoistAquaplanet(processes: AquaplanetProcesses = ALL_MOIST_PROCESSES, {
  dryConfig = HELD_SUAREZ_CONFIG, dryForcing = {
    heldSuarez: processes.moistTemperatureRelaxation ? 'moist-aquaplanet' : 'dry', diffusionEfoldingS: HELD_SUAREZ_DECAY_S,
  },
  captureWetColumnTemperature = false,
  capturePreWetState = false,
  captureVaporLedger = false,
  captureLayerHeating = false,
}: { dryConfig?: DryCoreConfig; dryForcing?: DryCoreForcing; captureWetColumnTemperature?: boolean; capturePreWetState?: boolean; captureVaporLedger?: boolean;
  captureLayerHeating?: boolean } = {}) {
  if (processes.cumulusConvection && !processes.advection) throw new RangeError('Kuo convection requires vapor transport')
  if (processes.shallowConvection && !processes.cumulusConvection) throw new RangeError('Shallow convection requires deep-convection selection')
  if (processes.verticalMomentumMixing && processes.boundaryLayerMixing !== 'stability-dependent') {
    throw new RangeError('Vertical momentum mixing requires stability-dependent boundary-layer coefficients')
  }
  const evaporationFraction = processes.precipitationEvaporationFraction ?? 0
  if (!(evaporationFraction >= 0 && evaporationFraction <= 1)) throw new RangeError('Invalid precipitation evaporation fraction')
  const core = createT21DryCore(dryConfig, dryForcing)
  const { grid, analyze, synthesize, areaMean } = core.transform
  const { radiusM, gasConstantJPerKgK, specificHeatJPerKgK } = dryConfig
  const reconstruction = processes.reconstructAllVaporFaces ? 'all-faces' : processes.reconstructVerticalVapor ? 'vertical' : 'upwind'
  const transport = createT21MoistTransport(grid, radiusM, reconstruction)
  const pointCount = grid.points
  const longitudeCount = grid.longitudesRad.length
  const pointAreaWeights = (captureVaporLedger || captureLayerHeating || processes.shallowConvection || processes.dryConvectiveAdjustment)
    && grid.latitudeWeights.map(weight => weight / (2 * longitudeCount))
  const seaTemperatureK = grid.latitudesRad.map(latitude => 271 + 29 * Math.exp(-0.5 * (latitude / seaTemperatureWidthRad) ** 2))

  /** Initialize the dry spectra and grid water inventory for a moist run. */
  function initialState(): MoistAquaplanetState {
    const dry = heldSuarezInitialState(core)
    const dryAirMassKgPerM2 = core.readLayerMassKgPerM2(dry)
    const { surfacePressurePa, layers } = core.readGrid(dry)
    const mixingRatioKgPerKg = dryAirMassKgPerM2.map((_, index) => {
      const point = index % pointCount
      const layer = layers[Math.floor(index / pointCount)]
      const saturationFraction = 0.9 * (layer.sigma / bottomSigma) ** 4
      return saturationFraction * saturationMixingRatioKgPerKg(layer.temperatureK[point], layer.sigma * surfacePressurePa[point])
    })
    return { dry, moisture: { dryAirMassKgPerM2, mixingRatioKgPerKg },
      ...(processes.surfaceWindStress ? { previousSurfaceStressPa: new Float64Array(pointCount) } : {}) }
  }

  /** Remap the mixing ratio to the updated dry air mass while retaining the water inventory. */
  function retainWater(state: MoistAquaplanetState, dry: DryCoreState) {
    const dryAirMassKgPerM2 = core.readLayerMassKgPerM2(dry)
    const mixingRatioKgPerKg = state.moisture.mixingRatioKgPerKg.map((ratio, index) =>
      ratio * (state.moisture.dryAirMassKgPerM2[index] / dryAirMassKgPerM2[index]),
    )
    return { ...state, dry, moisture: { dryAirMassKgPerM2, mixingRatioKgPerKg } }
  }

  /** Project column heating to the layer temperature spectra and account for rounding in the energy ledger. */
  function applyHeating(dry: DryCoreState, warming: readonly Float64Array[], expectedMass: Float64Array) {
    if (warming.length === 0) {
      return { dry, budget: { projectedHeatJPerM2: 0, appliedHeatJPerM2: 0, storageRoundoffBoundJPerM2: 0 } }
    }
    const projectedHeatJPerM2 = new Float64Array(pointCount)
    const appliedHeatJPerM2 = new Float64Array(pointCount)
    let storageRoundoffBoundJPerM2 = 0
    const updated = {
      ...dry,
      layers: dry.layers.map((layer, index) => {
        const layerWarming = warming[index]
        if (!layerWarming?.some(value => value !== 0)) return layer
        const increment = analyze(layerWarming)
        const previous = layer.temperatureAnomalyK
        const layerMass = expectedMass.subarray(index * pointCount, (index + 1) * pointCount)
        let spectralErrorBoundSquared = 0
        /** Add a projected temperature increment and accumulate the rounding bound for its coefficient. */
        function addIncrement(component: 'real' | 'imaginary') {
          return previous[component].map((value, mode) => {
            const change = increment[component][mode]
            spectralErrorBoundSquared += (Number.EPSILON * (Math.abs(value) + Math.abs(change))) ** 2
            return value + change
          })
        }
        const temperatureAnomalyK = { real: addIncrement('real'), imaginary: addIncrement('imaginary') }
        const projectedWarmingK = synthesize(increment)
        const appliedWarmingK = synthesize({
          real: temperatureAnomalyK.real.map((value, mode) => value - previous.real[mode]),
          imaginary: temperatureAnomalyK.imaginary.map((value, mode) => value - previous.imaginary[mode]),
        })
        const massRms = Math.sqrt(areaMean(layerMass.map(mass => mass ** 2)))
        storageRoundoffBoundJPerM2 += specificHeatJPerKgK * massRms * Math.sqrt(spectralErrorBoundSquared / (2 * Math.PI))
        for (let point = 0; point < pointCount; point++) {
          const heatCapacityJPerM2K = specificHeatJPerKgK * layerMass[point]
          projectedHeatJPerM2[point] += projectedWarmingK[point] * heatCapacityJPerM2K
          appliedHeatJPerM2[point] += appliedWarmingK[point] * heatCapacityJPerM2K
        }
        return { ...layer, temperatureAnomalyK }
      }),
    }
    return {
      dry: updated,
      budget: {
        projectedHeatJPerM2: areaMean(projectedHeatJPerM2),
        appliedHeatJPerM2: areaMean(appliedHeatJPerM2),
        storageRoundoffBoundJPerM2,
      },
    }
  }

  /** Read the per-layer area-weighted vapor storage for the optional moisture ledger. */
  function measureLayerVapor({ dryAirMassKgPerM2, mixingRatioKgPerKg }: MoistTransportState) {
    if (!captureVaporLedger || !pointAreaWeights) return undefined
    const storage = new Float64Array(SIGMA_LAYER_COUNT)
    for (const [index, mixingRatio] of mixingRatioKgPerKg.entries()) {
      const latitude = Math.floor((index % pointCount) / longitudeCount)
      storage[Math.floor(index / pointCount)] += pointAreaWeights[latitude] * dryAirMassKgPerM2[index] * mixingRatio
    }
    return storage
  }

  /** Apply the enabled column and surface processes and collect their water and heat diagnostics. */
  function finishStep(before: MoistAquaplanetState, advanced: MoistAquaplanetState, stepS: number, seaSurfaceTemperatureK?: Float64Array,
    seaIceWaterKgPerM2?: Float64Array, transportSupplyKgPerM2?: Float64Array, land?: LandMoistBoundary,
    prescribed?: { grid?: WetGrid; preRainRadiativeWarmingK?: readonly Float64Array[]; observeHandoff?: WetHandoffObserver },
    preparePreRainRadiation?: PreRainRadiation) {
    if (seaSurfaceTemperatureK && seaSurfaceTemperatureK.length !== pointCount) {
      throw new RangeError('Sea-surface temperatures must cover the Gaussian grid')
    }
    if (seaIceWaterKgPerM2 && (seaIceWaterKgPerM2.length !== pointCount
      || seaIceWaterKgPerM2.some(value => !(value >= 0 && Number.isFinite(value))))) {
      throw new RangeError('Surface ice water must be nonnegative and match the Gaussian grid')
    }
    const { dryAirMassKgPerM2, mixingRatioKgPerKg } = advanced.moisture
    const beforeVaporKgPerM2 = measureLayerVapor(before.moisture)
    const transportedVaporKgPerM2 = measureLayerVapor(advanced.moisture)
    const vaporChanges = beforeVaporKgPerM2 && transportedVaporKgPerM2 && {
      transportKgPerM2: transportedVaporKgPerM2.map((value, layer) => value - beforeVaporKgPerM2[layer]),
      surfaceExchangeKgPerM2: new Float64Array(SIGMA_LAYER_COUNT),
      mixingKgPerM2: new Float64Array(SIGMA_LAYER_COUNT),
      convectionKgPerM2: new Float64Array(SIGMA_LAYER_COUNT),
      ...(processes.shallowConvection ? { shallowConvectionKgPerM2: new Float64Array(SIGMA_LAYER_COUNT) } : {}),
      ...(processes.dryConvectiveAdjustment ? { dryAdjustmentKgPerM2: new Float64Array(SIGMA_LAYER_COUNT) } : {}),
      gridCondensationKgPerM2: new Float64Array(SIGMA_LAYER_COUNT),
      precipitationEvaporationKgPerM2: new Float64Array(SIGMA_LAYER_COUNT),
    }
    const previousStress = advanced.previousSurfaceStressPa
    if (processes.surfaceWindStress && previousStress?.length !== pointCount) {
      throw new RangeError('Previous sea surface stress must cover the Gaussian grid')
    }
    const momentumExchange = processes.surfaceWindStress ? new Float64Array(pointCount) : undefined
    const columnWindTargets = processes.verticalMomentumMixing ? SIGMA_CENTERS.map(() => ({
      wind: { east: new Float64Array(pointCount), north: new Float64Array(pointCount) }, heatJPerM2: new Float64Array(pointCount),
    })) : undefined
    const bottomMass = dryAirMassKgPerM2.subarray(bottomLayer * pointCount)
    const { grid: prescribedGrid, preRainRadiativeWarmingK: prescribedWarming, observeHandoff } = prescribed ?? {}
    const gridState = prescribedGrid ?? (processes.surfaceExchange || processes.condensation || processes.surfaceSensibleHeat
      || processes.boundaryLayerMixing || processes.dryConvectiveAdjustment || momentumExchange
      || captureWetColumnTemperature || capturePreWetState || transportSupplyKgPerM2 || prescribedWarming || preparePreRainRadiation || observeHandoff
      ? core.readGrid(advanced.dry) : undefined)
    const wetColumnTemperatureK = captureWetColumnTemperature && gridState?.layers.map(() => new Float64Array(pointCount))
    const preWetState = capturePreWetState && gridState && {
      surfacePressurePa: gridState.surfacePressurePa, temperatureK: gridState.layers.map(layer => layer.temperatureK),
      windMPerS: gridState.layers.map(layer => layer.windMPerS), mixingRatioKgPerKg: mixingRatioKgPerKg.slice(),
    }
    const columnHeatingK = captureLayerHeating && {
      surfaceSensible: new Float64Array(SIGMA_LAYER_COUNT), mixing: new Float64Array(SIGMA_LAYER_COUNT),
      convection: new Float64Array(SIGMA_LAYER_COUNT), gridCondensation: new Float64Array(SIGMA_LAYER_COUNT),
      ...(processes.shallowConvection ? { shallowConvection: new Float64Array(SIGMA_LAYER_COUNT) } : {}),
      ...(processes.dryConvectiveAdjustment ? { dryAdjustment: new Float64Array(SIGMA_LAYER_COUNT) } : {}),
      precipitationFallout: new Float64Array(SIGMA_LAYER_COUNT),
    }
    const exchangeKgPerM2 = new Float64Array(pointCount)
    const rainfallKgPerM2 = new Float64Array(pointCount)
    const splitPrecipitationPhase = processes.precipitationPhase || land !== undefined
    const snowfallKgPerM2 = splitPrecipitationPhase && new Float64Array(pointCount)
    const liquidRainfallKgPerM2 = splitPrecipitationPhase && new Float64Array(pointCount)
    const phaseHeatJPerM2 = splitPrecipitationPhase && new Float64Array(pointCount)
    const evaporatedPrecipitationKgPerM2 = evaporationFraction > 0 && new Float64Array(pointCount)
    const releasedHeatJPerM2 = new Float64Array(pointCount)
    const surfaceHeatJPerM2 = new Float64Array(pointCount)
    const sensibleWarming: Float64Array[] = []
    const mixedWarming: Float64Array[] = []
    const shallowWarming: Float64Array[] = []
    const shallowLedger = processes.shallowConvection && { areaFraction: 0, absoluteLayerHeatChangeJPerM2: 0,
      absoluteLayerWaterChangeKgPerM2: 0, columnHeatRoundoffAllowanceJPerM2: 0,
      maximumColumnHeatRoundoffFraction: 0, maximumColumnWaterRoundoffFraction: 0 }
    const dryAdjustmentWarming: Float64Array[] = []
    const dryAdjustmentLedger = processes.dryConvectiveAdjustment && { areaFraction: 0, absoluteLayerHeatChangeJPerM2: 0,
      absoluteLayerWaterChangeKgPerM2: 0, columnHeatRoundoffAllowanceJPerM2: 0,
      maximumColumnHeatRoundoffFraction: 0, maximumColumnWaterRoundoffFraction: 0 }
    const condensationWarming: Float64Array[] = []
    const convectiveRain = transportSupplyKgPerM2 && new Array<ConvectiveRain | undefined>(pointCount)
    const convectiveRainfallKgPerM2 = convectiveRain && new Float64Array(pointCount)
    const mixedHeatResidualJPerM2 = new Float64Array(pointCount)
    const mixedHeatRedistributedJPerM2 = new Float64Array(pointCount)
    const mixedWaterResidualKgPerM2 = new Float64Array(pointCount)
    const mixedWaterRedistributedKgPerM2 = new Float64Array(pointCount)
    const mixedHeatRoundoffJPerM2 = new Float64Array(pointCount)
    const mixedWaterRoundoffKgPerM2 = new Float64Array(pointCount)
    const expectedMass = core.readLayerMassKgPerM2(advanced.dry)
    const preRainRadiativeWarmingK = preparePreRainRadiation?.(expectedMass) ?? prescribedWarming
    let maximumDryMassErrorKgPerM2 = 0
    for (const [index, mass] of dryAirMassKgPerM2.entries()) {
      const columnMass = prescribedGrid
        ? prescribedGrid.surfacePressurePa[index % pointCount] * (SIGMA_LAYER_WIDTH / dryConfig.gravityMPerS2)
        : expectedMass[index]
      maximumDryMassErrorKgPerM2 = Math.max(maximumDryMassErrorKgPerM2, Math.abs(mass - columnMass))
    }
    if (gridState) {
      const { surfacePressurePa, layers } = gridState
      if (processes.surfaceSensibleHeat) sensibleWarming[bottomLayer] = new Float64Array(pointCount)
      if (processes.boundaryLayerMixing) mixedWarming.push(...layers.map(() => new Float64Array(pointCount)))
      if (processes.condensation || convectiveRain) condensationWarming.push(...layers.map(() => new Float64Array(pointCount)))
      const fallingCondensate = (splitPrecipitationPhase || evaporatedPrecipitationKgPerM2) && new Float64Array(layers.length)
      const convectiveCondensate = evaporatedPrecipitationKgPerM2 && convectiveRain && new Float64Array(layers.length)
      for (let point = 0; point < pointCount; point++) {
        const areaWeight = pointAreaWeights ? pointAreaWeights[Math.floor(point / longitudeCount)] : 0
        if (fallingCondensate) fallingCondensate.fill(0)
        if (convectiveCondensate) convectiveCondensate.fill(0)
        const availableIceWater = seaIceWaterKgPerM2?.[point] ?? 0
        const coveredByIce = availableIceWater > 0
        const onLand = land?.mask[point] === 1
        const landRoughnessM = onLand ? land.roughnessM[point] : undefined
        const pressurePa = surfacePressurePa[point]
        const column = layers.map(({ sigma, temperatureK }, layer) => ({
          pressurePa: sigma * pressurePa, temperatureK: temperatureK[point],
          mixingRatioKgPerKg: mixingRatioKgPerKg[layer * pointCount + point],
          dryAirMassKgPerM2: dryAirMassKgPerM2[layer * pointCount + point],
        }))
        const wind = layers[bottomLayer].windMPerS
        const surface = {
          seaSurfaceTemperatureK: seaSurfaceTemperatureK?.[point] ?? fixedSeaTemperatureK(point),
          surfacePressurePa: pressurePa, windSpeedMPerS: Math.hypot(wind.east[point], wind.north[point]),
        }
        const convectiveSupply = transportSupplyKgPerM2
          && Float64Array.from(column, (_, layer) => transportSupplyKgPerM2[layer * pointCount + point])
        if (momentumExchange && previousStress) {
          momentumExchange[point] = seaMomentumExchange(column[bottomLayer], surface, previousStress[point], dryConfig, coveredByIce,
            landRoughnessM).kgPerM2PerS
        }
        const scalar = processes.stabilityDependentSurfaceScalars || onLand
          ? seaScalarTransfer(column[bottomLayer], surface, previousStress?.[point] ?? 0, dryConfig, coveredByIce, landRoughnessM) : undefined
        if (processes.surfaceExchange) {
          const landSnow = onLand ? land.snowWaterKgPerM2[point] : 0
          const available = onLand ? (landSnow || land.soilWaterKgPerM2[point]) : coveredByIce ? availableIceWater : undefined
          const moistureTransfer = onLand && scalar && landSnow === 0 ? { ...scalar, massConductanceKgPerM2PerS:
            scalar.massConductanceKgPerM2PerS * soilEvaporationEfficiency(land.soilWaterKgPerM2[point], land.capacityKgPerM2[point]) } : scalar
          const exchange = exchangeSurfaceMoisture(column[bottomLayer], surface, stepS, gasConstantJPerKgK,
            available, moistureTransfer)
          column[bottomLayer] = exchange.layer
          exchangeKgPerM2[point] = exchange.netWaterToAtmosphereKgPerM2
        }
        if (processes.surfaceSensibleHeat) {
          const heat = exchangeSurfaceSensibleHeat(column[bottomLayer], surface, stepS, gasConstantJPerKgK, specificHeatJPerKgK, scalar)
          column[bottomLayer] = { ...column[bottomLayer], temperatureK: heat.temperatureK }
          sensibleWarming[bottomLayer][point] = heat.warmingK
          if (columnHeatingK) columnHeatingK.surfaceSensible[bottomLayer] += areaWeight * heat.warmingK
          surfaceHeatJPerM2[point] = heat.heatToAtmosphereJPerM2
        }
        observeHandoff?.('surface', point, column)
        if (processes.boundaryLayerMixing) {
          const winds = processes.boundaryLayerMixing === 'stability-dependent' ? layers.map(({ windMPerS }) => ({
            eastMPerS: windMPerS.east[point], northMPerS: windMPerS.north[point],
          })) : undefined
          const mixed = mixBoundaryLayerColumn(column, surface, stepS, dryConfig, winds,
            columnWindTargets ? 'scalars-and-momentum' : 'scalars')
          const momentum = mixed.momentum
          if (columnWindTargets && momentum) {
            for (const [layer, target] of columnWindTargets.entries()) {
              target.wind.east[point] = momentum.eastMPerS[layer]
              target.wind.north[point] = momentum.northMPerS[layer]
              target.heatJPerM2[point] = momentum.layerHeatJPerM2[layer]
            }
          }
          for (const [layer, updated] of mixed.layers.entries()) {
            const previous = column[layer]
            const layerMass = previous.dryAirMassKgPerM2
            const heatChange = layerMass * specificHeatJPerKgK * mixed.warmingK[layer]
            const waterChange = layerMass * (updated.mixingRatioKgPerKg - previous.mixingRatioKgPerKg)
            mixedWarming[layer][point] = mixed.warmingK[layer]
            mixedHeatResidualJPerM2[point] += heatChange
            mixedHeatRedistributedJPerM2[point] += Math.abs(heatChange)
            mixedHeatRoundoffJPerM2[point] += mixingRoundoffAllowance * layerMass * specificHeatJPerKgK * previous.temperatureK
            mixedWaterResidualKgPerM2[point] += waterChange
            mixedWaterRedistributedKgPerM2[point] += Math.abs(waterChange)
            mixedWaterRoundoffKgPerM2[point] += mixingRoundoffAllowance * layerMass * previous.mixingRatioKgPerKg
            if (vaporChanges) vaporChanges.mixingKgPerM2[layer] += areaWeight * waterChange
            if (columnHeatingK) columnHeatingK.mixing[layer] += areaWeight * mixed.warmingK[layer]
            if (convectiveSupply) convectiveSupply[layer] += waterChange
            column[layer] = updated
          }
        }
        observeHandoff?.('diffusion', point, column)
        if (preRainRadiativeWarmingK) {
          for (const [layer, local] of column.entries()) {
            column[layer] = { ...local, temperatureK: local.temperatureK + preRainRadiativeWarmingK[layer][point] }
          }
        }
        if (convectiveRain && convectiveRainfallKgPerM2 && convectiveSupply) {
          convectiveSupply[bottomLayer] += exchangeKgPerM2[point]
          const { specificHumidity } = tetensSaturation(surface.seaSurfaceTemperatureK, pressurePa,
            gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
          const { convection, shallowSourceLayer } = diagnoseKuoConvection(column, convectiveSupply, gasConstantJPerKgK, specificHeatJPerKgK,
            { temperatureK: surface.seaSurfaceTemperatureK, pressurePa, specificHumidity }, processes.kuoSupplyPartition)
          if (convection) {
            const { rainfallKgPerM2: rainKgPerM2, baseLayer, topLayer, latentHeatingJPerM2 } = convection
            convectiveRain[point] = { rainfallKgPerM2: rainKgPerM2, baseLayer, topLayer }
            convectiveRainfallKgPerM2[point] = rainKgPerM2
            rainfallKgPerM2[point] = rainKgPerM2
            releasedHeatJPerM2[point] = latentHeatingJPerM2
            for (const [layer, updated] of convection.layers.entries()) {
              if (vaporChanges) vaporChanges.convectionKgPerM2[layer] += areaWeight * updated.dryAirMassKgPerM2
                * (updated.mixingRatioKgPerKg - column[layer].mixingRatioKgPerKg)
              if (columnHeatingK) columnHeatingK.convection[layer] += areaWeight * convection.warmingK[layer]
              column[layer] = updated
              condensationWarming[layer][point] = convection.warmingK[layer]
              if (fallingCondensate) {
                fallingCondensate[layer] = convection.warmingK[layer] * updated.dryAirMassKgPerM2 * specificHeatJPerKgK / LATENT_HEAT_J_PER_KG
                if (convectiveCondensate) convectiveCondensate[layer] = fallingCondensate[layer]
              }
            }
          } else if (shallowLedger && shallowSourceLayer !== undefined) {
            const shallow = mixShallowConvectionColumn(column, { stepS, surfacePressurePa: pressurePa,
              sourceLayer: shallowSourceLayer, gravityMPerS2: dryConfig.gravityMPerS2,
              gasConstantJPerKgK, specificHeatJPerKgK })
            if (shallow) {
              if (!shallowWarming.length) shallowWarming.push(...layers.map(() => new Float64Array(pointCount)))
              let heatResidualJPerM2 = 0
              let waterResidualKgPerM2 = 0
              let heatScaleJPerM2 = 0
              let waterScaleKgPerM2 = 0
              shallowLedger.areaFraction += areaWeight
              for (const [layer, updated] of shallow.layers.entries()) {
                const previous = column[layer]
                const mass = previous.dryAirMassKgPerM2
                const warmingK = shallow.warmingK[layer]
                const heatChange = mass * specificHeatJPerKgK * warmingK
                const waterChange = mass * (updated.mixingRatioKgPerKg - previous.mixingRatioKgPerKg)
                shallowWarming[layer][point] = warmingK
                heatResidualJPerM2 += heatChange
                waterResidualKgPerM2 += waterChange
                heatScaleJPerM2 += mass * specificHeatJPerKgK * previous.temperatureK
                waterScaleKgPerM2 += mass * previous.mixingRatioKgPerKg
                shallowLedger.absoluteLayerHeatChangeJPerM2 += areaWeight * Math.abs(heatChange)
                shallowLedger.absoluteLayerWaterChangeKgPerM2 += areaWeight * Math.abs(waterChange)
                if (vaporChanges?.shallowConvectionKgPerM2) vaporChanges.shallowConvectionKgPerM2[layer] += areaWeight * waterChange
                if (columnHeatingK && columnHeatingK.shallowConvection) columnHeatingK.shallowConvection[layer] += areaWeight * warmingK
                column[layer] = updated
              }
              shallowLedger.maximumColumnHeatRoundoffFraction = Math.max(shallowLedger.maximumColumnHeatRoundoffFraction,
                Math.abs(heatResidualJPerM2) / (mixingRoundoffAllowance * heatScaleJPerM2))
              shallowLedger.columnHeatRoundoffAllowanceJPerM2 += areaWeight * mixingRoundoffAllowance * heatScaleJPerM2
              if (waterResidualKgPerM2 !== 0) {
                shallowLedger.maximumColumnWaterRoundoffFraction = Math.max(shallowLedger.maximumColumnWaterRoundoffFraction,
                  Math.abs(waterResidualKgPerM2) / (mixingRoundoffAllowance * waterScaleKgPerM2))
              }
            }
          }
        }
        observeHandoff?.('convection', point, column)
        if (dryAdjustmentLedger) {
          const adjustment = adjustDryConvectionColumn(column, pressurePa, gasConstantJPerKgK / specificHeatJPerKgK)
          if (adjustment) {
            if (!dryAdjustmentWarming.length) dryAdjustmentWarming.push(...layers.map(() => new Float64Array(pointCount)))
            dryAdjustmentLedger.areaFraction += areaWeight
            let heatResidualJPerM2 = 0
            let waterResidualKgPerM2 = 0
            let heatScaleJPerM2 = 0
            let waterScaleKgPerM2 = 0
            for (const [layer, adjusted] of adjustment.layers.entries()) {
              const local = column[layer]
              if (local === adjusted) continue
              const warmingK = adjustment.warmingK[layer]
              const heatCapacityJPerM2K = local.dryAirMassKgPerM2 * specificHeatJPerKgK
              const heatChange = heatCapacityJPerM2K * warmingK
              const waterChange = local.dryAirMassKgPerM2 * (adjusted.mixingRatioKgPerKg - local.mixingRatioKgPerKg)
              heatResidualJPerM2 += heatChange
              waterResidualKgPerM2 += waterChange
              heatScaleJPerM2 += heatCapacityJPerM2K * (local.temperatureK + adjusted.temperatureK)
              waterScaleKgPerM2 += local.dryAirMassKgPerM2 * (local.mixingRatioKgPerKg + adjusted.mixingRatioKgPerKg)
              dryAdjustmentLedger.absoluteLayerHeatChangeJPerM2 += areaWeight * Math.abs(heatChange)
              dryAdjustmentLedger.absoluteLayerWaterChangeKgPerM2 += areaWeight * Math.abs(waterChange)
              dryAdjustmentWarming[layer][point] = warmingK
              if (vaporChanges?.dryAdjustmentKgPerM2) vaporChanges.dryAdjustmentKgPerM2[layer] += areaWeight * waterChange
              if (columnHeatingK && columnHeatingK.dryAdjustment) columnHeatingK.dryAdjustment[layer] += areaWeight * warmingK
              column[layer] = adjusted
            }
            const heatRoundoffJPerM2 = mixingRoundoffAllowance * heatScaleJPerM2
            dryAdjustmentLedger.columnHeatRoundoffAllowanceJPerM2 += areaWeight * heatRoundoffJPerM2
            dryAdjustmentLedger.maximumColumnHeatRoundoffFraction = Math.max(dryAdjustmentLedger.maximumColumnHeatRoundoffFraction,
              Math.abs(heatResidualJPerM2) / heatRoundoffJPerM2)
            if (waterResidualKgPerM2 !== 0) {
              dryAdjustmentLedger.maximumColumnWaterRoundoffFraction = Math.max(dryAdjustmentLedger.maximumColumnWaterRoundoffFraction,
                Math.abs(waterResidualKgPerM2) / (mixingRoundoffAllowance * waterScaleKgPerM2))
            }
          }
        }
        observeHandoff?.('dryAdjustment', point, column)
        if (processes.condensation) {
          const adjustment = adjustColumnSaturation(column, specificHeatJPerKgK,
            processes.tetensCondensation ? gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K : undefined)
          rainfallKgPerM2[point] += adjustment.precipitationKgPerM2
          releasedHeatJPerM2[point] += adjustment.latentHeatingJPerM2
          for (const [layer, adjusted] of adjustment.layers.entries()) {
            mixingRatioKgPerKg[layer * pointCount + point] = adjusted.mixingRatioKgPerKg
            condensationWarming[layer][point] += adjustment.warmingK[layer]
            if (fallingCondensate) fallingCondensate[layer] += adjustment.condensateKgPerM2[layer]
            if (vaporChanges) vaporChanges.gridCondensationKgPerM2[layer] -= areaWeight * adjustment.condensateKgPerM2[layer]
            if (columnHeatingK) columnHeatingK.gridCondensation[layer] += areaWeight * adjustment.warmingK[layer]
            column[layer] = adjusted
          }
        } else if (processes.boundaryLayerMixing || convectiveRain || dryAdjustmentLedger) {
          for (const [layer, updated] of column.entries()) {
            mixingRatioKgPerKg[layer * pointCount + point] = updated.mixingRatioKgPerKg
          }
        } else {
          mixingRatioKgPerKg[bottomLayer * pointCount + point] = column[bottomLayer].mixingRatioKgPerKg
        }
        observeHandoff?.('condensation', point, column)
        const phaseChanges = processes.precipitationPhase === true || onLand
        if (fallingCondensate && rainfallKgPerM2[point] > 0 && (phaseChanges || evaporatedPrecipitationKgPerM2)) {
          const fallout = descendPrecipitation(column, fallingCondensate, specificHeatJPerKgK,
            { phaseChanges, surfaceTemperatureK: surface.seaSurfaceTemperatureK,
              evaporationFraction, convectiveCondensateKgPerM2: convectiveCondensate || undefined,
              dryAirGasConstantJPerKgK: gasConstantJPerKgK })
          if (snowfallKgPerM2 && liquidRainfallKgPerM2 && phaseHeatJPerM2) {
            snowfallKgPerM2[point] = fallout.snowKgPerM2
            liquidRainfallKgPerM2[point] = fallout.rainKgPerM2
            phaseHeatJPerM2[point] = fallout.phaseHeatJPerM2
          }
          if (evaporatedPrecipitationKgPerM2) {
            evaporatedPrecipitationKgPerM2[point] = fallout.evaporatedKgPerM2
            rainfallKgPerM2[point] = fallout.rainKgPerM2 + fallout.snowKgPerM2
            if (convectiveRainfallKgPerM2) convectiveRainfallKgPerM2[point] = fallout.convectiveFalloutKgPerM2
          }
          releasedHeatJPerM2[point] += fallout.netHeatJPerM2
          for (const [layer, warmingK] of fallout.warmingK.entries()) {
            condensationWarming[layer][point] += warmingK
            if (vaporChanges) vaporChanges.precipitationEvaporationKgPerM2[layer] += areaWeight * fallout.vaporAddedKgPerM2[layer]
            if (columnHeatingK) columnHeatingK.precipitationFallout[layer] += areaWeight * warmingK
            const local = column[layer]
            const ratio = local.mixingRatioKgPerKg + fallout.vaporAddedKgPerM2[layer] / local.dryAirMassKgPerM2
            mixingRatioKgPerKg[layer * pointCount + point] = ratio
            column[layer] = { ...local, temperatureK: local.temperatureK + warmingK, mixingRatioKgPerKg: ratio }
          }
        } else if (liquidRainfallKgPerM2) liquidRainfallKgPerM2[point] = rainfallKgPerM2[point]
        observeHandoff?.('fallout', point, column)
        if (wetColumnTemperatureK) {
          for (const [layer, local] of column.entries()) wetColumnTemperatureK[layer][point] = local.temperatureK
        }
      }
    }
    const sensible = applyHeating(advanced.dry, sensibleWarming, expectedMass)
    const mixed = applyHeating(sensible.dry, mixedWarming, expectedMass)
    const radiative = preRainRadiativeWarmingK && applyHeating(mixed.dry, preRainRadiativeWarmingK, expectedMass)
    const beforeRain = radiative ? radiative.dry : mixed.dry
    const shallow = shallowWarming.length ? applyHeating(beforeRain, shallowWarming, expectedMass) : undefined
    const adjustedDry = applyHeating(shallow?.dry ?? beforeRain, dryAdjustmentWarming, expectedMass)
    const condensation = applyHeating(adjustedDry.dry, condensationWarming, expectedMass)
    const verticalMix = columnWindTargets && gridState && applyVerticalWindMixing(core.transform, condensation.dry.layers,
      gridState.layers.map(layer => layer.windMPerS), expectedMass, columnWindTargets)
    const verticallyHeated = verticalMix && applyHeating({ ...condensation.dry, layers: verticalMix.updated.map(update => update.layer) },
      verticalMix.updated.map(({ heatJPerM2 }, layer) => heatJPerM2.map((heat, point) =>
        heat / (specificHeatJPerKgK * expectedMass[layer * pointCount + point]))), expectedMass)
    const beforeDrag = verticallyHeated ? verticallyHeated.dry : condensation.dry
    const drag = momentumExchange && gridState && applySurfaceWindStress(core.transform, beforeDrag.layers[bottomLayer],
      verticalMix ? verticalMix.updated[bottomLayer].wind : gridState.layers[bottomLayer].windMPerS, bottomMass, momentumExchange, stepS)
    const dragWarming: Float64Array[] = []
    if (drag) dragWarming[bottomLayer] = drag.heatedJPerM2.map((heat, point) => heat / (specificHeatJPerKgK * bottomMass[point]))
    const heated = drag && applyHeating({ ...beforeDrag,
      layers: beforeDrag.layers.map((layer, index) => index === bottomLayer ? drag.layer : layer) }, dragWarming, expectedMass)
    const afterVaporKgPerM2 = measureLayerVapor(advanced.moisture)
    const netSeaInputKgPerM2 = areaMean(exchangeKgPerM2)
    if (vaporChanges) vaporChanges.surfaceExchangeKgPerM2[bottomLayer] = netSeaInputKgPerM2
    return {
      state: { dry: heated ? heated.dry : beforeDrag, moisture: advanced.moisture,
        ...(drag ? { previousSurfaceStressPa: drag.stressPa } : {}) },
      surfaceTransfers: { waterToAtmosphereKgPerM2: exchangeKgPerM2, sensibleHeatToAtmosphereJPerM2: surfaceHeatJPerM2 },
      precipitation: { rainfallKgPerM2, convectiveRainfallKgPerM2,
        ...(evaporatedPrecipitationKgPerM2 ? { evaporatedPrecipitationKgPerM2 } : {}),
        ...(snowfallKgPerM2 && liquidRainfallKgPerM2 ? { snowfallKgPerM2, liquidRainfallKgPerM2 } : {}) },
      ...(wetColumnTemperatureK ? { wetColumnTemperatureK } : {}),
      ...(preWetState ? { preWetState } : {}),
      ...(columnHeatingK ? { columnHeatingK } : {}),
      ...(convectiveRain ? { convectiveRain } : {}),
      ...(radiative ? { preRainRadiationBudget: radiative.budget } : {}),
      budget: {
        dryStageEnergyJPerM2: core.budgets(advanced.dry).dryEnergyJPerM2,
        netSeaInputKgPerM2, rainfallKgPerM2: areaMean(rainfallKgPerM2),
        ...(beforeVaporKgPerM2 && vaporChanges && afterVaporKgPerM2 ? { layerVapor: {
          beforeKgPerM2: beforeVaporKgPerM2, afterKgPerM2: afterVaporKgPerM2, changes: vaporChanges,
        } } : {}),
        ...(evaporatedPrecipitationKgPerM2 ? { evaporatedPrecipitationKgPerM2: areaMean(evaporatedPrecipitationKgPerM2) } : {}),
        ...(snowfallKgPerM2 && phaseHeatJPerM2 ? { snowfallKgPerM2: areaMean(snowfallKgPerM2), precipitationPhaseHeatJPerM2: areaMean(phaseHeatJPerM2) } : {}),
        releasedHeatJPerM2: areaMean(releasedHeatJPerM2), ...condensation.budget, maximumDryMassErrorKgPerM2,
        ...(radiative ? { prescribedPreRainRadiation: radiative.budget } : {}),
        ...(convectiveRainfallKgPerM2 ? { convectiveRainfallKgPerM2: areaMean(convectiveRainfallKgPerM2) } : {}),
        ...(shallowLedger ? { shallowConvection: { ...shallowLedger,
          ...(shallow?.budget ?? { projectedHeatJPerM2: 0, appliedHeatJPerM2: 0, storageRoundoffBoundJPerM2: 0 }),
        } } : {}),
        ...(dryAdjustmentLedger ? { dryConvectiveAdjustment: { ...dryAdjustmentLedger, ...adjustedDry.budget } } : {}),
        ...(drag && heated ? { surfaceWindStress: { ...drag.budget, ...heated.budget } } : {}),
        ...(verticalMix && verticallyHeated ? { verticalMomentumMixing: { ...verticalMix.budget, ...verticallyHeated.budget } } : {}),
        ...(processes.surfaceSensibleHeat ? { surfaceSensibleHeat: {
          netHeatJPerM2: areaMean(surfaceHeatJPerM2),
          absoluteHeatJPerM2: areaMean(surfaceHeatJPerM2.map(Math.abs)),
          ...sensible.budget,
        } } : {}),
        ...(processes.boundaryLayerMixing ? { boundaryLayerMixing: {
          netHeatJPerM2: areaMean(mixedHeatResidualJPerM2),
          absoluteColumnHeatResidualJPerM2: areaMean(mixedHeatResidualJPerM2.map(Math.abs)),
          absoluteColumnWaterResidualKgPerM2: areaMean(mixedWaterResidualKgPerM2.map(Math.abs)),
          absoluteLayerHeatChangeJPerM2: areaMean(mixedHeatRedistributedJPerM2),
          absoluteLayerWaterChangeKgPerM2: areaMean(mixedWaterRedistributedKgPerM2),
          columnHeatRoundoffAllowanceJPerM2: areaMean(mixedHeatRoundoffJPerM2),
          columnWaterRoundoffAllowanceKgPerM2: areaMean(mixedWaterRoundoffKgPerM2),
          ...mixed.budget,
        } } : {}),
      },
    }
  }

  /** Integrate atmospheric vapor storage and validate nonnegative inventories. */
  function waterBudget(state: MoistAquaplanetState, { surfacePressurePa, layers } = core.readGrid(state.dry)) {
    const { dryAirMassKgPerM2, mixingRatioKgPerKg } = state.moisture
    const columnWater = new Float64Array(pointCount)
    const columnSupersaturation = new Float64Array(pointCount)
    let minimumMixingRatioKgPerKg = Infinity
    for (const [index, ratio] of mixingRatioKgPerKg.entries()) {
      if (!Number.isFinite(ratio) || ratio < 0) throw new RangeError('Invalid water vapor in moist aquaplanet')
      const point = index % pointCount
      const layer = layers[Math.floor(index / pointCount)]
      const saturation = saturationMixingRatioKgPerKg(layer.temperatureK[point], layer.sigma * surfacePressurePa[point])
      minimumMixingRatioKgPerKg = Math.min(minimumMixingRatioKgPerKg, ratio)
      columnWater[point] += dryAirMassKgPerM2[index] * ratio
      columnSupersaturation[point] += dryAirMassKgPerM2[index] * Math.max(0, ratio - saturation)
    }
    return {
      waterKgPerM2: areaMean(columnWater), minimumMixingRatioKgPerKg,
      supersaturatedWaterKgPerM2: areaMean(columnSupersaturation),
    }
  }

  /** Close a dry step with grid moisture transport and pass its supply to wet physics. */
  function stepWithTransport(state: MoistAquaplanetState, dry: DryCoreState, transfers: ClosedAirMassTransfers,
    stepS: number, seaSurfaceTemperatureK?: Float64Array, seaIceWaterKgPerM2?: Float64Array, land?: LandMoistBoundary,
    preparePreRainRadiation?: PreRainRadiation) {
    if (processes.cumulusConvection) {
      if (processes.reconstructAllVaporFaces) {
        const moisture = transport.advance(state.moisture, transfers)
        const previous = state.moisture
        const transportSupplyKgPerM2 = moisture.mixingRatioKgPerKg.map((ratio, index) => ratio * moisture.dryAirMassKgPerM2[index]
          - previous.mixingRatioKgPerKg[index] * previous.dryAirMassKgPerM2[index])
        return finishStep(state, { ...state, dry, moisture }, stepS, seaSurfaceTemperatureK, seaIceWaterKgPerM2, transportSupplyKgPerM2, land,
          undefined, preparePreRainRadiation)
      }
      const { state: moisture, horizontalVaporConvergenceKgPerM2 } = transport.advanceWithConvergence(state.moisture, transfers)
      return finishStep(state, { ...state, dry, moisture }, stepS, seaSurfaceTemperatureK, seaIceWaterKgPerM2, horizontalVaporConvergenceKgPerM2, land,
        undefined, preparePreRainRadiation)
    }
    return finishStep(state, { ...state, dry, moisture: transport.advance(state.moisture, transfers) }, stepS, seaSurfaceTemperatureK, seaIceWaterKgPerM2,
      undefined, land, undefined, preparePreRainRadiation)
  }

  /** Advance the coupled reference model through one complete time step. */
  function step(state: MoistAquaplanetState, stepS: number, seaSurfaceTemperatureK?: Float64Array, seaIceWaterKgPerM2?: Float64Array,
    land?: LandMoistBoundary, preparePreRainRadiation?: PreRainRadiation) {
    const vapor = processes.moistDynamics === false ? undefined : state.moisture.mixingRatioKgPerKg
    if (processes.advection) {
      const { state: dry, transfers } = core.stepWithMassTransfers(state.dry, stepS, 'semi-implicit', vapor)
      return stepWithTransport(state, dry, transfers, stepS, seaSurfaceTemperatureK, seaIceWaterKgPerM2, land, preparePreRainRadiation)
    }
    return finishStep(state, retainWater(state, core.stepSemiImplicit(state.dry, stepS, vapor)), stepS, seaSurfaceTemperatureK, seaIceWaterKgPerM2,
      undefined, land, undefined, preparePreRainRadiation)
  }

  /** Advance moisture and column processes using the supplied dry dynamics and optional vapor transport. */
  async function stepWithDynamics(state: MoistAquaplanetState, dynamics: AsyncMoistDynamics, seaSurfaceTemperatureK?: Float64Array,
    seaIceWaterKgPerM2?: Float64Array, land?: LandMoistBoundary, vaporTransport?: AsyncVaporTransport, preparePreRainRadiation?: PreRainRadiation,
    currentVaporForDynamics?: Float64Array) {
    if (vaporTransport && !processes.advection) throw new RangeError('Custom vapor transport requires advection')
    const vapor = processes.moistDynamics === false ? undefined : currentVaporForDynamics ?? state.moisture.mixingRatioKgPerKg
    if (processes.advection) {
      const { state: dry, transfers } = await dynamics.stepWithMassTransfers(state.dry, vapor)
      if (vaporTransport) {
        const { moisture, transportSupplyKgPerM2 } = await vaporTransport(state, dry, transfers, dynamics.stepS)
        return finishStep(state, { ...state, dry, moisture }, dynamics.stepS, seaSurfaceTemperatureK, seaIceWaterKgPerM2, transportSupplyKgPerM2, land,
          undefined, preparePreRainRadiation)
      }
      return stepWithTransport(state, dry, transfers, dynamics.stepS, seaSurfaceTemperatureK, seaIceWaterKgPerM2, land, preparePreRainRadiation)
    }
    return finishStep(state, retainWater(state, await dynamics.step(state.dry, vapor)), dynamics.stepS, seaSurfaceTemperatureK, seaIceWaterKgPerM2,
      undefined, land, undefined, preparePreRainRadiation)
  }

  /** Read the prescribed sea temperature for the point's latitude band. */
  function fixedSeaTemperatureK(point: number) {
    return seaTemperatureK[Math.floor(point / longitudeCount)]
  }

  /** Run column physics on supplied grid and surface states for process isolation. */
  function stepPrescribedWetPhysics(state: MoistAquaplanetState, physicalSpanS: number, boundary: PrescribedWetBoundary) {
    const { surfaceTemperatureK, seaIceWaterKgPerM2, transportSupplyKgPerM2, land, grid, preRainRadiativeWarmingK, observeHandoff } = boundary
    if (!Number.isFinite(physicalSpanS) || physicalSpanS <= 0) throw new RangeError('Invalid wet physics interval')
    if ((processes.cumulusConvection || transportSupplyKgPerM2)
      && transportSupplyKgPerM2?.length !== pointCount * SIGMA_LAYER_COUNT) {
      throw new RangeError('Prescribed convection supply must cover every cell')
    }
    /** Check that a prescribed field spans the grid and obeys its sign constraint. */
    const validField = (values: Float64Array, positive = false) => values.length === pointCount
      && values.every(value => Number.isFinite(value) && (!positive || value > 0))
    if (preRainRadiativeWarmingK && (preRainRadiativeWarmingK.length !== SIGMA_LAYER_COUNT
      || preRainRadiativeWarmingK.some(layer => !validField(layer)))) {
      throw new RangeError('Prescribed radiation must cover the Gaussian grid and sigma layers')
    }
    const mixingRatioKgPerKg = state.moisture.mixingRatioKgPerKg.slice()
    if (!grid) return finishStep(state, { ...state, moisture: { ...state.moisture, mixingRatioKgPerKg } },
      physicalSpanS, surfaceTemperatureK, seaIceWaterKgPerM2, transportSupplyKgPerM2, land, { preRainRadiativeWarmingK, observeHandoff })
    if (!validField(grid.surfacePressurePa, true) || grid.layers.length !== SIGMA_LAYER_COUNT
      || grid.layers.some(layer => !validField(layer.temperatureK, true)
        || !validField(layer.windMPerS.east) || !validField(layer.windMPerS.north))
      || mixingRatioKgPerKg.length !== pointCount * SIGMA_LAYER_COUNT) {
      throw new RangeError('Prescribed wet fields must cover the Gaussian grid and sigma layers')
    }
    const wetGrid = { surfacePressurePa: grid.surfacePressurePa,
      layers: grid.layers.map((layer, index) => ({ ...layer, sigma: SIGMA_CENTERS[index] })) }
    const layerMass = grid.surfacePressurePa.map(pressure => pressure * (SIGMA_LAYER_WIDTH / dryConfig.gravityMPerS2))
    const dryAirMassKgPerM2 = new Float64Array(mixingRatioKgPerKg.length)
    for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) dryAirMassKgPerM2.set(layerMass, layer * pointCount)
    const withPrescribedMass = { ...state, moisture: { ...state.moisture, dryAirMassKgPerM2 } }
    return finishStep(withPrescribedMass, { ...withPrescribedMass, moisture: { dryAirMassKgPerM2, mixingRatioKgPerKg } },
      physicalSpanS, surfaceTemperatureK, seaIceWaterKgPerM2, transportSupplyKgPerM2, land,
      { grid: wetGrid, preRainRadiativeWarmingK, observeHandoff })
  }

  return { core, initialState, step, stepWithDynamics, stepPrescribedWetPhysics, waterBudget, applyHeating, fixedSeaTemperatureK }
}
