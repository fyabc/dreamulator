import { clearSkyLongwaveTransmission } from './clearSkyLongwave'
import type { StockAtmospherePrediction } from './stockAtmosphereStep'
import type { StockGpuSurfaceView, StockSurfaceSnapshot } from './stockSurfaceExchange'
import { advanceStockRainColumns, prepareStockColumnBoundary } from './stockColumnStep'
import { stockLayerHeatCapacityJPerM2K } from './stockThermodynamics'
import type { StockLongwaveColumn } from './stockLongwave'
import type { StockGpuColumnBatch, StockSurfaceRadiation } from './stockColumnWebGpu'
import { solveStockRadiationColumn, type StockRadiationBatch, type StockRadiationFluxes } from './stockRadiation'
import { solveShortwaveColumn, type ShortwaveForcing } from './shortwaveColumn'
import type { CloudLongwaveColumn } from './cloudLongwave'
import type { LiquidCloudAlbedoFit, LiquidCloudProfile } from './cloudShortwave'
import type { DryCoreConfig } from './dryCore'
import { HELD_SUAREZ_CONFIG, HELD_SUAREZ_DECAY_S } from './heldSuarez'
import type { KuoSupplyPartition } from './kuoConvection'
import { landSnowAlbedo, stepLandColumn } from './landColumn'
import { createLandSurface, type LandSurfaceConfig, type LandSurfaceState } from './landSurface'
import { solveEpsLongwaveColumn } from './longwaveColumn'
import { ALL_MOIST_PROCESSES, createT21MoistAquaplanet, type AsyncMoistDynamics, type AsyncVaporTransport, type MoistAquaplanetState } from './moistAquaplanet'
import { LATENT_HEAT_J_PER_KG } from './moistColumn'
import { radiativePaths } from './radiativePaths'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createSlabOcean } from './slabOcean'
import { advanceSeaIceConcentration, seaIceAlbedo, seaIceAtmosphereCovered, seaIceCapExchange, seaIceCovered, seaIceDensityKgPerM3, seawaterFreezingTemperatureK,
  stepSeaIce, validateSeaIceColumn } from './seaIce'
import type { SeaIceShortwaveAlbedo } from './seaIce'
import { createT21StellarForcing, type StellarOrbit, type StellarSampleClock } from './stellarForcing'
import { diagnoseStratiformCloud } from './stratiformCloud'

export interface AquaplanetRadiation {
  readonly orbit: StellarOrbit
  readonly surfaceGeopotentialM2PerS2?: Float64Array
  readonly land?: LandSurfaceConfig
  readonly reconstructVerticalVapor?: boolean
  readonly reconstructAllVaporFaces?: boolean
  readonly moistDynamics?: boolean
  readonly verticalMomentumMixing?: boolean
  readonly sunlightSampling?: 'step-midpoint' | 'whole-minute-step-start' | StellarSampleClock
  readonly radiationPreWetThermodynamics?: boolean
  readonly stockRadiationOrder?: boolean
  readonly stabilityDependentSurfaceScalars?: boolean
  readonly stabilityDependentBoundaryLayer?: boolean
  readonly tetensCondensation?: boolean
  readonly shortwave: Omit<ShortwaveForcing, 'incomingShortwaveWPerM2' | 'zenithCosine'>
  readonly surfaceEmissivity: number
  readonly landSurfaceEmissivity?: number
  readonly carbonDioxideMassFraction: number
  readonly ozoneMassFractionByLayer: Float64Array
  readonly waterContinuumPerGPerCm2: number
  readonly cumulusConvection?: boolean
  readonly kuoSupplyPartition?: KuoSupplyPartition
  readonly shallowConvection?: boolean
  readonly dryConvectiveAdjustment?: boolean
  readonly precipitationEvaporationFraction?: number
  readonly prescribedCloud?: CloudLongwaveColumn & { readonly includeShortwave?: boolean }
  readonly stratiformCloud?: {
    readonly criticalRelativeHumidity: Float64Array
    readonly convectiveRainfallDayS?: number
    readonly albedoFit?: LiquidCloudAlbedoFit
  }
}

export interface RadiativeAquaplanetState {
  readonly atmosphere: MoistAquaplanetState
  readonly elapsedS: number
  readonly slabTemperatureK?: Float64Array
  readonly land?: LandSurfaceState
  readonly radiationCloudHistory?: { readonly layerFraction: readonly Float64Array[]; readonly liquidMassFraction: readonly Float64Array[] }
  readonly seaIce?: { readonly thicknessM: Float64Array; readonly skinTemperatureK: Float64Array; readonly snowWaterKgPerM2: Float64Array;
    readonly pendingBasalCoolingJPerM2: Float64Array; readonly concentration: Float64Array }
}

type RadiationHistoryInput = Pick<RadiativeAquaplanetState, 'elapsedS' | 'radiationCloudHistory' | 'land'>

interface MixedLayerOceanConfig {
  readonly depthM: number
  readonly initialTemperatureK: number | Float64Array
  readonly seaIce?: { readonly initialThicknessM?: number | Float64Array; readonly snow?: boolean;
    readonly shortwaveAlbedo?: SeaIceShortwaveAlbedo }
}

/** Couple the moist atmosphere to radiation and the selected land, ocean and ice boundaries. */
export function createT21RadiativeAquaplanet(radiation: AquaplanetRadiation, dryConfig: DryCoreConfig = HELD_SUAREZ_CONFIG,
  oceanConfig?: MixedLayerOceanConfig, { captureVaporLedger = false, captureCloudStage = false, captureLayerHeating = false }:
  { captureVaporLedger?: boolean; captureCloudStage?: boolean; captureLayerHeating?: boolean } = {}) {
  if (dryConfig.rotationRadPerS !== radiation.orbit.rotationRadPerS) {
    throw new RangeError('Radiative and dynamical rotation rates must match')
  }
  const { surfaceEmissivity, landSurfaceEmissivity = surfaceEmissivity } = radiation
  if (![surfaceEmissivity, landSurfaceEmissivity].every(value => value >= 0 && value <= 1)) {
    throw new RangeError('Invalid longwave surface emissivity')
  }
  const carbonMassFraction = radiation.carbonDioxideMassFraction
  const carbonMoleFraction = (carbonMassFraction / 44.01) / (carbonMassFraction / 44.01 + (1 - carbonMassFraction) / 28.97)
  const model = createT21MoistAquaplanet({ ...ALL_MOIST_PROCESSES, surfaceSensibleHeat: true,
    boundaryLayerMixing: radiation.stabilityDependentBoundaryLayer ? 'stability-dependent' : true,
    surfaceWindStress: true, cumulusConvection: radiation.cumulusConvection, shallowConvection: radiation.shallowConvection,
    dryConvectiveAdjustment: radiation.dryConvectiveAdjustment, kuoSupplyPartition: radiation.kuoSupplyPartition,
    precipitationPhase: oceanConfig?.seaIce?.snow,
    reconstructVerticalVapor: radiation.reconstructVerticalVapor, reconstructAllVaporFaces: radiation.reconstructAllVaporFaces,
    moistDynamics: radiation.moistDynamics,
    verticalMomentumMixing: radiation.verticalMomentumMixing,
    stabilityDependentSurfaceScalars: radiation.stabilityDependentSurfaceScalars, tetensCondensation: radiation.tetensCondensation,
    precipitationEvaporationFraction: radiation.precipitationEvaporationFraction },
    { dryConfig, dryForcing: { diffusionEfoldingS: HELD_SUAREZ_DECAY_S, surfaceGeopotentialM2PerS2: radiation.surfaceGeopotentialM2PerS2 },
      captureWetColumnTemperature: radiation.stratiformCloud !== undefined, capturePreWetState: radiation.radiationPreWetThermodynamics,
      captureVaporLedger, captureLayerHeating })
  const { core } = model
  const { grid, areaMean } = core.transform
  const longitudeCount = grid.longitudesRad.length
  const heatingWeights = captureLayerHeating && grid.latitudeWeights.map(weight => weight / (2 * longitudeCount))
  const landSurface = radiation.land && createLandSurface(radiation.land, grid.points)
  const sunlight = createT21StellarForcing(grid, radiation.orbit)
  const sunlightSampling = radiation.sunlightSampling ?? 'step-midpoint'
  const ozoneMassFraction = radiation.ozoneMassFractionByLayer.slice()
  const prescribedCloud = radiation.prescribedCloud && structuredClone(radiation.prescribedCloud)
  const stratiformCloud = radiation.stratiformCloud && structuredClone(radiation.stratiformCloud)
  const stockRadiationOrder = radiation.stockRadiationOrder === true
  if (stockRadiationOrder && (!stratiformCloud || radiation.radiationPreWetThermodynamics)) {
    throw new RangeError('Stock radiation order requires diagnosed clouds and replaces the pre-wet input probe')
  }
  if (prescribedCloud && stratiformCloud) throw new RangeError('Choose either prescribed or diagnosed clouds')
  if (prescribedCloud?.includeShortwave && prescribedCloud.optics.kind !== 'liquid') {
    throw new RangeError('Shortwave clouds require an in-cloud liquid water path')
  }
  const prescribedShortwaveCloud = prescribedCloud?.includeShortwave && prescribedCloud.optics.kind === 'liquid'
    ? { ...prescribedCloud.optics, layerCloudFraction: prescribedCloud.layerCloudFraction } : undefined
  const slab = oceanConfig && createSlabOcean(oceanConfig.depthM)
  /** Expand a uniform boundary value or copy an existing Gaussian-grid field. */
  function gridField(value: number | Float64Array) {
    return typeof value === 'number' ? new Float64Array(grid.points).fill(value) : value.slice()
  }
  const initialTemperature = oceanConfig?.initialTemperatureK
  const initialSlabTemperatureK = initialTemperature === undefined ? undefined : gridField(initialTemperature)
  const initialIceThicknessM = oceanConfig?.seaIce && gridField(oceanConfig.seaIce.initialThicknessM ?? 0)
  const iceOptics = oceanConfig?.seaIce?.shortwaveAlbedo && { ...oceanConfig.seaIce.shortwaveAlbedo }
  if (iceOptics && !(iceOptics.at273K >= 0 && iceOptics.at273K <= iceOptics.maximum && iceOptics.maximum <= 1)) {
    throw new RangeError('Invalid sea ice shortwave albedo')
  }
  if (initialSlabTemperatureK && (initialSlabTemperatureK.length !== grid.points
    || initialSlabTemperatureK.some(value => !(value > 0 && Number.isFinite(value))))) {
    throw new RangeError('Initial sea temperature must be positive and cover the Gaussian grid')
  }

  /** Recover sea-surface temperature and radiatively exposed ice from the current ocean state. */
  function oceanBoundary(state: RadiativeAquaplanetState) {
    if ((state.slabTemperatureK !== undefined) !== (slab !== undefined)
      || (state.slabTemperatureK && (state.slabTemperatureK.length !== grid.points
        || state.slabTemperatureK.some(value => !(value > 0 && Number.isFinite(value)))))) {
      throw new RangeError('Sea state does not match the configured ocean on the Gaussian grid')
    }
    const { seaIce, slabTemperatureK } = state
    if ((seaIce !== undefined) !== (initialIceThicknessM !== undefined)) throw new RangeError('Sea ice state does not match the ocean configuration')
    if (!seaIce) return { temperatureK: slabTemperatureK }
    if (!slabTemperatureK || seaIce.thicknessM.length !== grid.points || seaIce.skinTemperatureK.length !== grid.points
      || seaIce.snowWaterKgPerM2.length !== grid.points || seaIce.pendingBasalCoolingJPerM2.length !== grid.points
      || seaIce.concentration.length !== grid.points) {
      throw new RangeError('Sea ice state fields must cover the Gaussian grid')
    }
    const iceWaterKgPerM2 = new Float64Array(grid.points)
    for (let point = 0; point < grid.points; point++) {
      if (landSurface?.mask[point] === 1) continue
      validateSeaIceColumn({ temperatureK: slabTemperatureK[point], thicknessM: seaIce.thicknessM[point],
        skinTemperatureK: seaIce.skinTemperatureK[point], snowWaterKgPerM2: seaIce.snowWaterKgPerM2[point], concentration: seaIce.concentration[point] })
      if (seaIceAtmosphereCovered(seaIce.concentration[point])) {
        iceWaterKgPerM2[point] = seaIce.thicknessM[point] * seaIceDensityKgPerM3 + seaIce.snowWaterKgPerM2[point]
      }
    }
    return { temperatureK: seaIce.skinTemperatureK, iceWaterKgPerM2 }
  }

  /** Combine ocean and land reservoirs into the fields read by the column physics. */
  function surfaceBoundary(state: RadiativeAquaplanetState) {
    const ocean = oceanBoundary(state)
    const landState = state.land
    if ((landState === undefined) !== (landSurface === undefined)) throw new RangeError('Land state does not match configuration')
    if (!landState || !landSurface) return { ...ocean, land: undefined }
    const land = landSurface.boundary(landState)
    const temperatureK = Float64Array.from(land.mask, (isLand, point) =>
      isLand ? landState.temperatureK[0][point] : ocean.temperatureK?.[point] ?? model.fixedSeaTemperatureK(point))
    return { ...ocean, temperatureK, land }
  }

  /** Evaluate stellar forcing at the orbital and rotation times chosen by the sampling mode. */
  function sampleSunlight(elapsedS: number, stepS: number) {
    if (typeof sunlightSampling === 'function') {
      const { orbitalElapsedS, rotationElapsedS } = sunlightSampling(elapsedS, stepS)
      return sunlight(orbitalElapsedS, rotationElapsedS)
    }
    return sunlight(sunlightSampling === 'whole-minute-step-start'
      ? 60 * Math.floor(elapsedS / 60) : elapsedS + stepS / 2)
  }

  /** Convert a column's surface pressure to pressures at the uniform sigma interfaces. */
  function interfacePressures(surfacePressurePa: number) {
    return Float64Array.from({ length: SIGMA_LAYER_COUNT + 1 }, (_, level) => surfacePressurePa * level / SIGMA_LAYER_COUNT)
  }

  type RadiationSurface = Partial<Pick<ReturnType<typeof surfaceBoundary>, 'temperatureK' | 'iceWaterKgPerM2'>> & {
    readonly stock?: readonly StockSurfaceSnapshot[]
  }

  /** Extract one column and convert dry-air mixing ratios into specific humidity. */
  function columnHumidity(ratios: Float64Array, point: number) {
    return Float64Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) => {
      const ratio = ratios[layer * grid.points + point]
      return ratio / (1 + ratio)
    })
  }

  /** Prepare the shared optical paths and the radiative lower boundary for one column. */
  function prepareColumn(before: RadiationHistoryInput, surface: RadiationSurface,
    light: ReturnType<typeof sunlight>, point: number, interfacePressurePa: Float64Array, layerTemperatureK: Float64Array,
    waterVaporMassFraction: Float64Array, cloud?: LiquidCloudProfile) {
    const stock = surface.stock?.[point]
    const surfaceTemperatureK = stock?.skinTemperatureK ?? surface.temperatureK?.[point] ?? model.fixedSeaTemperatureK(point)
    const onLand = stock?.land ?? landSurface?.mask[point] === 1
    const thermalColumn: StockLongwaveColumn = { interfacePressurePa, layerTemperatureK, waterVaporMassFraction, ozoneMassFraction,
      gravityMPerS2: dryConfig.gravityMPerS2, carbonDioxideMoleFraction: carbonMoleFraction,
      waterContinuumPerGPerCm2: radiation.waterContinuumPerGPerCm2,
      surfaceTemperatureK, surfaceEmissivity: onLand ? landSurfaceEmissivity : surfaceEmissivity,
      cloud: cloud ? { layerCloudFraction: cloud.layerCloudFraction,
        optics: { kind: 'liquid' as const, inCloudLiquidWaterPathKgPerM2: cloud.inCloudLiquidWaterPathKgPerM2 } } : prescribedCloud }
    const coveredByIce = (surface.iceWaterKgPerM2?.[point] ?? 0) > 0
    const legacyAlbedo = !stock && onLand && before.land && landSurface
      ? landSnowAlbedo(landSurface.bareAlbedo[point], before.land.snowWaterKgPerM2[point], surfaceTemperatureK,
        landSurface.warmSnowAlbedo[point], landSurface.coldSnowAlbedo[point])
      : coveredByIce ? seaIceAlbedo(surfaceTemperatureK, iceOptics) : undefined
    const visibleSurfaceAlbedo = stock?.albedo[0] ?? legacyAlbedo ?? radiation.shortwave.visibleSurfaceAlbedo
    const nearInfraredSurfaceAlbedo = stock?.albedo[1] ?? legacyAlbedo ?? radiation.shortwave.nearInfraredSurfaceAlbedo
    const forcing = { ...radiation.shortwave,
      visibleSurfaceAlbedo, nearInfraredSurfaceAlbedo,
      incomingShortwaveWPerM2: light.incomingShortwaveWPerM2[point], zenithCosine: light.zenithCosine[point] }
    return { stock: Boolean(stock), thermalColumn, carbonDioxideMassFraction: radiation.carbonDioxideMassFraction, forcing,
      shortwaveCloud: cloud ? { ...cloud, albedoFit: stratiformCloud?.albedoFit } : prescribedShortwaveCloud }
  }

  /** Solve the stock or idealized radiative budget for the supplied column. */
  function solvePreparedColumn(column: ReturnType<typeof prepareColumn>) {
    if (column.stock) return solveStockRadiationColumn(column)
    const { thermalColumn, forcing, shortwaveCloud, carbonDioxideMassFraction } = column
    const paths = radiativePaths({ ...thermalColumn, carbonDioxideMassFraction })
    return {
      longwave: solveEpsLongwaveColumn({ ...thermalColumn,
        pathTransmission: clearSkyLongwaveTransmission(paths, radiation.waterContinuumPerGPerCm2) }),
      shortwave: solveShortwaveColumn(paths, forcing, shortwaveCloud),
    }
  }

  /** Compute both radiative budgets when no precomputed flux is available. */
  function solveColumn(...args: Parameters<typeof prepareColumn>) {
    return solvePreparedColumn(prepareColumn(...args))
  }

  /** Allocate one Gaussian-grid field per atmospheric layer. */
  function layerGrids() {
    return Array.from({ length: SIGMA_LAYER_COUNT }, () => new Float64Array(grid.points))
  }

  /** Prepare radiation on the old cloud history and expose its heating to the wet step. */
  function prepareRadiation(before: RadiativeAquaplanetState, stepS: number, surface: ReturnType<typeof surfaceBoundary>,
    vapor = before.atmosphere.moisture.mixingRatioKgPerKg) {
    const history = before.radiationCloudHistory
    if ((history !== undefined) !== stockRadiationOrder) throw new RangeError('Cloud history does not match the radiation order')
    if (!history) return undefined
    const input = core.readGrid(before.atmosphere.dry)
    /** Solve early radiation and convert each layer's flux convergence using its dry mass. */
    const evaluate = (dryMass: Float64Array) => evaluateEarlyRadiation(before, stepS, surface, input,
      (point, layer) => {
        const mixing = vapor[layer * grid.points + point]
        return mixing / (1 + mixing)
      }, (point, layer) => dryMass[layer * grid.points + point] * dryConfig.specificHeatJPerKgK).solve()
    let columns: ReturnType<typeof solveColumn>[] = []
    /** Supply radiative warming to the column step and retain the associated fluxes. */
    const prepare: NonNullable<Parameters<typeof model.step>[5]> = dryMass => {
      const evaluated = evaluate(dryMass)
      columns = evaluated.columns
      return evaluated.temperatureKPerS.map(layer => layer.map(rate => rate * stepS))
    }
    return {
      /** Expose the column fluxes computed by the latest preparation call. */
      get columns() { return columns }, prepare, input, vapor }
  }

  /** Evaluate all radiation columns using previous cloud fields and the supplied atmospheric state. */
  function evaluateEarlyRadiation(before: RadiationHistoryInput, stepS: number, surface: RadiationSurface,
    input: Pick<StockAtmospherePrediction['adiabaticGrid'], 'surfacePressurePa' | 'layers'>,
    specificHumidityAt: (point: number, layer: number) => number, heatCapacityAt: (point: number, layer: number) => number) {
    const history = before.radiationCloudHistory
    if (!history) throw new RangeError('Early radiation requires previous cloud history')
    const { layerFraction, liquidMassFraction } = history
    const light = sampleSunlight(before.elapsedS, stepS)
    /** Allocate the geometry and thermodynamic workspace for one radiation column. */
    const scratch = () => ({
      interfaces: new Float64Array(SIGMA_LAYER_COUNT + 1), temperature: new Float64Array(SIGMA_LAYER_COUNT),
      vapor: new Float64Array(SIGMA_LAYER_COUNT), layerCloudFraction: new Float64Array(SIGMA_LAYER_COUNT),
      inCloudLiquidWaterPathKgPerM2: new Float64Array(SIGMA_LAYER_COUNT),
    })
    /** Gather the entry state of one radiation column with the preceding cloud field. */
    function readColumn(point: number, { interfaces, temperature, vapor, layerCloudFraction, inCloudLiquidWaterPathKgPerM2 } = scratch()) {
      const pressure = input.surfacePressurePa[point]
      for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) {
        interfaces[layer + 1] = pressure * (layer + 1) / SIGMA_LAYER_COUNT
        temperature[layer] = input.layers[layer].temperatureK[point]
        vapor[layer] = specificHumidityAt(point, layer)
        layerCloudFraction[layer] = layerFraction[layer][point]
        inCloudLiquidWaterPathKgPerM2[layer] = liquidMassFraction[layer][point] * (interfaces[layer + 1] - interfaces[layer])
          / dryConfig.gravityMPerS2
      }
      return prepareColumn(before, surface, light, point, interfaces, temperature, vapor, { layerCloudFraction, inCloudLiquidWaterPathKgPerM2 })
    }
    /** Convert the radiative flux convergence to one heating tendency per layer and grid point. */
    function collect(solveAt: (point: number) => ReturnType<typeof solvePreparedColumn>) {
      const temperatureKPerS = layerGrids()
      const columns: ReturnType<typeof solvePreparedColumn>[] = []
      for (let point = 0; point < grid.points; point++) {
        const solved = solveAt(point)
        columns.push(solved)
        for (const [level, field] of temperatureKPerS.entries()) {
          const heatingWPerM2 = solved.shortwave.layerHeatingWPerM2[level] + solved.longwave.layerHeatingWPerM2[level]
          field[point] = heatingWPerM2 / heatCapacityAt(point, level)
        }
      }
      return { columns, temperatureKPerS }
    }
    /** Construct the ordered batch from the adiabatic forecast and previous cloud state. */
    const readColumns = () => Array.from({ length: grid.points }, (_, point) => readColumn(point))
    /** Stream one column at a time into the GPU upload buffer. */
    function streamColumns() {
      const pooled = scratch()
      return (point: number) => readColumn(point, pooled)
    }
    /** Diagnose heating from a batch returned in Gaussian grid order. */
    function fromFluxes(columns: readonly StockRadiationFluxes[]) {
      if (columns.length !== grid.points) throw new RangeError('Expected radiation fluxes for every Gaussian column')
      return collect(point => columns[point])
    }
    return {
      streamColumns,
      light,
      /** Compute the reference fluxes directly on the CPU. */
      solve: () => collect(point => solvePreparedColumn(readColumn(point))),
      /** Resolve both flux budgets with the supplied batch, preserving the column order. */
      async solveBatch(batch: StockRadiationBatch) {
        return fromFluxes(await batch(readColumns()))
      },
    }
  }

  /** Compute stock radiative fluxes on the adiabatic forecast and convert heating to its physical span. */
  function evaluateStockRadiation(before: RadiationHistoryInput, stepS: number,
    { adiabaticGrid, specificHumidityKgPerKg, clock }: Pick<StockAtmospherePrediction, 'adiabaticGrid' | 'specificHumidityKgPerKg' | 'clock'>,
    surface: RadiationSurface) {
    const evaluated = evaluateEarlyRadiation(before, stepS, surface, adiabaticGrid,
      (point, layer) => specificHumidityKgPerKg[layer][point],
      (point, layer) => stockLayerHeatCapacityJPerM2K(adiabaticGrid.surfacePressurePa[point], dryConfig.gravityMPerS2,
        dryConfig.specificHeatJPerKgK, specificHumidityKgPerKg[layer][point]))
    /** Convert the heating rate into the warming over the stock physical span. */
    const warming = (result: ReturnType<typeof evaluated.solve>) =>
      ({ ...result, columnWarmingK: result.temperatureKPerS.map(layer => layer.map(rate => rate * clock.physicalSpanS)) })
    return {
      streamColumns: evaluated.streamColumns, light: evaluated.light,
      /** Evaluate stock warming with CPU radiation. */
      solve: () => warming(evaluated.solve()),
      /** Evaluate stock warming from a shared radiation batch. */
      solveBatch: (batch: StockRadiationBatch) => evaluated.solveBatch(batch).then(warming),
    }
  }

  /** Build the current surface boundary and use it in the stock early-radiation evaluation. */
  function prepareStockRadiation(before: RadiativeAquaplanetState, stepS: number, prediction: Parameters<typeof evaluateStockRadiation>[2]) {
    return evaluateStockRadiation(before, stepS, prediction, surfaceBoundary(before)).solve()
  }

  /** Combine the column energy exchanges for the host land and ocean reservoirs. */
  function stockSurfaceFluxes(columns: readonly StockSurfaceRadiation[], surface: ReturnType<typeof prepareStockColumnBoundary>['surface']) {
    const netSurfaceHeatWPerM2 = Float64Array.from(columns, ({ shortwave, longwave }, point) =>
      shortwave.surfaceHeatingWPerM2 + longwave.surfaceHeatingWPerM2 - surface.sensibleHeatToAirWPerM2[point]
      - surface.latentHeatToAirWPerM2[point])
    return { ...surface, netSurfaceHeatWPerM2 }
  }

  /** Assemble surface mixing and the radiation inputs before advancing moist physics. */
  function prepareStockColumnPhysics(before: RadiationHistoryInput, stepS: number, prediction: StockAtmospherePrediction,
    surfaces: readonly StockSurfaceSnapshot[], landStepS: number) {
    if (!stratiformCloud) throw new RangeError('Stock column physics requires configured cloud thresholds')
    if (surfaces.length !== grid.points) throw new RangeError('Stock surface history must cover the Gaussian grid')
    const prepared = prepareStockColumnBoundary(prediction, dryConfig, surfaces, landStepS)
    const radiate = evaluateStockRadiation(before, stepS, prediction, { stock: surfaces })
    const cloudSettings = { criticalRelativeHumidity: stratiformCloud.criticalRelativeHumidity,
      solarDayS: stratiformCloud.convectiveRainfallDayS ?? 86_400 }
    /** Advance the same moist and surface tendencies for either radiation backend. */
    function finishColumn(radiation: ReturnType<typeof radiate.solve>) {
      const wet = advanceStockRainColumns(prediction, dryConfig, prepared, radiation.columnWarmingK, cloudSettings)
      return { ...wet, radiation, surface: stockSurfaceFluxes(radiation.columns, prepared.surface) }
    }
    return { radiate, finishColumn }
  }

  /** Advance stock column physics with the reference CPU radiation. */
  function advanceStockColumnPhysics(before: RadiationHistoryInput, stepS: number, prediction: StockAtmospherePrediction,
    surfaces: readonly StockSurfaceSnapshot[], landStepS = stepS) {
    const { radiate, finishColumn } = prepareStockColumnPhysics(before, stepS, prediction, surfaces, landStepS)
    return finishColumn(radiate.solve())
  }

  /** Advance stock column physics using the supplied radiation batch. */
  async function advanceStockColumnPhysicsWithRadiation(batch: StockRadiationBatch, ...args: Parameters<typeof prepareStockColumnPhysics>) {
    const { radiate, finishColumn } = prepareStockColumnPhysics(...args)
    return finishColumn(await radiate.solveBatch(batch))
  }

  /** Supply the invariant optical properties for a resident column run. */
  function stockGpuRadiationConstants() {
    return { ozoneMassFraction, carbonDioxideMoleFraction: carbonMoleFraction,
      waterContinuumPerGPerCm2: radiation.waterContinuumPerGPerCm2, landSurfaceEmissivity,
      oceanSurfaceEmissivity: surfaceEmissivity, visibleIrradianceFraction: radiation.shortwave.visibleIrradianceFraction,
      rayleighSpectralScale: radiation.shortwave.rayleighSpectralScale }
  }

  /** Supply the cloud thresholds used for every formal step. */
  function stockGpuCloudSettings() {
    if (!stratiformCloud) throw new RangeError('Stock GPU radiation requires cloud thresholds')
    return { criticalRelativeHumidity: stratiformCloud.criticalRelativeHumidity,
      solarDayS: stratiformCloud.convectiveRainfallDayS ?? 86_400 }
  }

  /** Advance the whole GPU column from the shared advected state, retaining the public flux handoff. */
  async function advanceStockColumnPhysicsOnGpu(batch: StockGpuColumnBatch, before: RadiationHistoryInput, stepS: number,
    prediction: StockAtmospherePrediction, surfaces: readonly StockSurfaceSnapshot[], surfaceStepS: number, surfaceView?: StockGpuSurfaceView) {
    if (!stratiformCloud || surfaces.length !== grid.points) throw new RangeError('Expected stock GPU cloud and surface inputs')
    const radiate = evaluateStockRadiation(before, stepS, prediction, { stock: surfaces })
    const cloudSettings = { criticalRelativeHumidity: stratiformCloud.criticalRelativeHumidity,
      solarDayS: stratiformCloud.convectiveRainfallDayS ?? 86_400 }
    const history = before.radiationCloudHistory
    if (!history) throw new RangeError('Stock GPU radiation requires previous cloud history')
    const radiationGrid = { ...radiate.light, ...stockGpuRadiationConstants(),
      layerCloudFraction: history.layerFraction, liquidWaterMassFraction: history.liquidMassFraction }
    const { radiation: fluxes, surface, ...wet } = await batch({
      radiationGrid, radiationAt: radiate.streamColumns(), prediction, surfaces, surfaceStepS, cloudSettings, surfaceView,
    })
    return { ...wet, radiation: { columns: fluxes }, surface: stockSurfaceFluxes(fluxes, surface) }
  }

  /** Close the coupled step and collect the radiative and surface budget terms. */
  function finish(result: ReturnType<typeof model.step>, before: RadiativeAquaplanetState, stepS: number,
    surface: ReturnType<typeof surfaceBoundary>, early?: ReturnType<typeof prepareRadiation>) {
    const { iceWaterKgPerM2 } = surface
    const { state: moist, surfaceTransfers, wetColumnTemperatureK, preWetState, convectiveRain, precipitation, columnHeatingK, preRainRadiationBudget } = result
    const { convectiveRainfallKgPerM2: convectiveFallout } = precipitation
    if (stratiformCloud && !wetColumnTemperatureK) throw new Error('Missing temperature from the moist column stage')
    if (radiation.radiationPreWetThermodynamics && !preWetState) throw new Error('Missing pre-wet radiation inputs')
    if (early && (early.columns.length !== grid.points || !preRainRadiationBudget)) throw new Error('Missing pre-rain radiation result')
    const { surfacePressurePa, layers } = core.readGrid(moist.dry)
    const light = early ? undefined : sampleSunlight(before.elapsedS, stepS)
    const layerWarming = early ? undefined : layerGrids()
    const layerHeatingK = columnHeatingK && {
      ...columnHeatingK, shortwave: new Float64Array(layers.length), longwave: new Float64Array(layers.length),
    }
    const topNetWPerM2 = new Float64Array(grid.points)
    const surfaceNetWPerM2 = new Float64Array(grid.points)
    const absorbedSolarWPerM2 = new Float64Array(grid.points)
    const outgoingLongwaveWPerM2 = new Float64Array(grid.points)
    const atmosphereNetWPerM2 = new Float64Array(grid.points)
    const atmosphereAbsoluteWPerM2 = new Float64Array(grid.points)
    const cloudCover = stratiformCloud && new Float64Array(grid.points)
    const layerCloudFraction = stratiformCloud && layers.map(() => new Float64Array(grid.points))
    const nextCloudLiquidMassFraction = early && layerGrids()
    const cloudStage = captureCloudStage && wetColumnTemperatureK && {
      surfacePressurePa: early?.input.surfacePressurePa ?? surfacePressurePa, layerTemperatureK: wetColumnTemperatureK,
      projectedLayerTemperatureK: layers.map(layer => layer.temperatureK),
      layerSpecificHumidityKgPerKg: layers.map(() => new Float64Array(grid.points)),
      convectionTopLayer: new Int8Array(grid.points).fill(-1), convectionBaseLayer: new Int8Array(grid.points).fill(-1),
      convectiveRainfallKgPerM2: new Float64Array(grid.points),
    }
    const nextSlabTemperatureK = before.slabTemperatureK?.slice()
    const land = before.land && { temperatureK: before.land.temperatureK.map(layer => layer.slice()),
      soilWaterKgPerM2: before.land.soilWaterKgPerM2.slice(), snowWaterKgPerM2: before.land.snowWaterKgPerM2.slice() }
    const landFluxes = land && { runoffKgPerM2: new Float64Array(grid.points), storedWaterKgPerM2: new Float64Array(grid.points),
      netWaterKgPerM2: new Float64Array(grid.points), storedHeatJPerM2: new Float64Array(grid.points), netHeatJPerM2: new Float64Array(grid.points),
      heatRoundoffBoundJPerM2: new Float64Array(grid.points) }
    let maximumLandWaterResidualKgPerM2 = 0
    let maximumLandHeatRoundoffFraction = 0
    const seaIce = before.seaIce && { thicknessM: before.seaIce.thicknessM.slice(), skinTemperatureK: before.seaIce.skinTemperatureK.slice(),
      snowWaterKgPerM2: before.seaIce.snowWaterKgPerM2.slice(), pendingBasalCoolingJPerM2: new Float64Array(grid.points),
      concentration: before.seaIce.concentration.slice() }
    const frozenWaterKgPerM2 = seaIce && new Float64Array(grid.points)
    const iceVaporToAtmosphereKgPerM2 = seaIce && new Float64Array(grid.points)
    const oceanHeatJPerM2 = slab && new Float64Array(grid.points)
    const oceanRoundoffJPerM2 = slab && new Float64Array(grid.points)
    let maximumColumnResidualWPerM2 = 0
    let maximumOceanRoundoffFraction = 0
    let maximumIceWaterRoundoffFraction = 0
    let maximumSnowWaterRoundoffFraction = 0
    const dryMass = core.readLayerMassKgPerM2(moist.dry)
    for (let point = 0; point < grid.points; point++) {
      const interfacePressurePa = interfacePressures(early?.input.surfacePressurePa[point] ?? surfacePressurePa[point])
      const waterVaporMassFraction = columnHumidity(moist.moisture.mixingRatioKgPerKg, point)
      const preWetHumidity = preWetState && columnHumidity(preWetState.mixingRatioKgPerKg, point)
      const layerTemperatureK = Float64Array.from(layers, (layer, index) => preWetState?.temperatureK[index][point] ?? layer.temperatureK[point])
      const localConvectiveRain = convectiveRain?.[point]
      const diagnosedCloud = stratiformCloud && wetColumnTemperatureK && diagnoseStratiformCloud({ interfacePressurePa, waterVaporMassFraction,
        ...(localConvectiveRain && convectiveFallout ? { convection: { topLayer: localConvectiveRain.topLayer,
          baseLayer: localConvectiveRain.baseLayer, surfaceRainfallKgPerM2: convectiveFallout[point], stepS,
          rainfallDayS: stratiformCloud.convectiveRainfallDayS } } : {}),
        layerTemperatureK: Float64Array.from(wetColumnTemperatureK, temperatures => temperatures[point]),
        criticalRelativeHumidity: stratiformCloud.criticalRelativeHumidity, gravityMPerS2: dryConfig.gravityMPerS2,
        dryAirGasConstantJPerKgK: dryConfig.gasConstantJPerKgK,
        ...(early ? { stockLiquidWater: {
          layerTemperatureK: Float64Array.from(early.input.layers, layer => layer.temperatureK[point]),
          waterVaporMassFraction: columnHumidity(early.vapor, point),
        } } : {}) })
      if (diagnosedCloud && cloudCover && layerCloudFraction) {
        cloudCover[point] = 1 - diagnosedCloud.layerCloudFraction.reduce((clear, fraction) => clear * (1 - fraction), 1)
        for (const [layer, fraction] of diagnosedCloud.layerCloudFraction.entries()) layerCloudFraction[layer][point] = fraction
        if (nextCloudLiquidMassFraction) {
          for (const [layer, path] of diagnosedCloud.inCloudLiquidWaterPathKgPerM2.entries()) {
            nextCloudLiquidMassFraction[layer][point] = path * dryConfig.gravityMPerS2 / (interfacePressurePa[layer + 1] - interfacePressurePa[layer])
          }
        }
      }
      if (cloudStage) {
        for (const [layer, humidity] of waterVaporMassFraction.entries()) cloudStage.layerSpecificHumidityKgPerKg[layer][point] = humidity
        if (localConvectiveRain && convectiveFallout) {
          cloudStage.convectionTopLayer[point] = localConvectiveRain.topLayer
          cloudStage.convectionBaseLayer[point] = localConvectiveRain.baseLayer
          cloudStage.convectiveRainfallKgPerM2[point] = convectiveFallout[point]
        }
      }
      const onLand = landSurface?.mask[point] === 1
      const coveredByIce = (iceWaterKgPerM2?.[point] ?? 0) > 0
      const { longwave, shortwave } = early?.columns[point] ?? solveColumn(before, surface, light!, point, interfacePressurePa,
        layerTemperatureK, preWetHumidity || waterVaporMassFraction, diagnosedCloud || undefined)
      absorbedSolarWPerM2[point] = shortwave.absorbedAtTopWPerM2
      outgoingLongwaveWPerM2[point] = longwave.outgoingAtTopWPerM2
      topNetWPerM2[point] = shortwave.absorbedAtTopWPerM2 - longwave.outgoingAtTopWPerM2
      surfaceNetWPerM2[point] = shortwave.surfaceHeatingWPerM2 + longwave.surfaceHeatingWPerM2
      const radiativeHeat = stepS * surfaceNetWPerM2[point]
      const sensibleHeat = surfaceTransfers.sensibleHeatToAtmosphereJPerM2[point]
      const waterToAtmosphereKgPerM2 = surfaceTransfers.waterToAtmosphereKgPerM2[point]
      const latentHeat = LATENT_HEAT_J_PER_KG * waterToAtmosphereKgPerM2
      if (onLand && before.land && land && landFluxes) {
        const local = stepLandColumn({ temperatureK: Float64Array.from(before.land.temperatureK, layer => layer[point]),
          soilWaterKgPerM2: before.land.soilWaterKgPerM2[point], snowWaterKgPerM2: before.land.snowWaterKgPerM2[point] },
        landSurface.capacityKgPerM2[point], { stepS, netHeatJPerM2: radiativeHeat - sensibleHeat - latentHeat, waterToAtmosphereKgPerM2,
          rainfallKgPerM2: precipitation.liquidRainfallKgPerM2?.[point] ?? precipitation.rainfallKgPerM2[point],
          snowfallKgPerM2: precipitation.snowfallKgPerM2?.[point] ?? 0 })
        for (const [layer, field] of land.temperatureK.entries()) field[point] = local.state.temperatureK[layer]
        land.soilWaterKgPerM2[point] = local.state.soilWaterKgPerM2
        land.snowWaterKgPerM2[point] = local.state.snowWaterKgPerM2
        landFluxes.runoffKgPerM2[point] = local.runoffKgPerM2
        landFluxes.storedWaterKgPerM2[point] = local.storedWaterKgPerM2
        landFluxes.netWaterKgPerM2[point] = local.netWaterKgPerM2
        landFluxes.storedHeatJPerM2[point] = local.storedHeatJPerM2
        landFluxes.netHeatJPerM2[point] = local.netHeatWithSnowJPerM2
        landFluxes.heatRoundoffBoundJPerM2[point] = local.heatRoundoffBoundJPerM2
        maximumLandHeatRoundoffFraction = Math.max(maximumLandHeatRoundoffFraction,
          Math.abs(local.storedHeatJPerM2 - local.netHeatWithSnowJPerM2) / local.heatRoundoffBoundJPerM2)
        maximumLandWaterResidualKgPerM2 = Math.max(maximumLandWaterResidualKgPerM2, Math.abs(local.storedWaterKgPerM2 - local.netWaterKgPerM2))
      } else if (slab && nextSlabTemperatureK && oceanHeatJPerM2 && oceanRoundoffJPerM2) {
        let local: ReturnType<typeof slab.step>
        if (before.seaIce && seaIce && frozenWaterKgPerM2 && iceVaporToAtmosphereKgPerM2) {
          const iceVapor = coveredByIce ? surfaceTransfers.waterToAtmosphereKgPerM2[point] : 0
          const ice = stepSeaIce({ temperatureK: nextSlabTemperatureK[point], thicknessM: before.seaIce.thicknessM[point],
            skinTemperatureK: before.seaIce.skinTemperatureK[point], snowWaterKgPerM2: before.seaIce.snowWaterKgPerM2[point],
            concentration: before.seaIce.concentration[point] },
          radiativeHeat - sensibleHeat - latentHeat, stepS, slab.heatCapacityJPerM2K, iceVapor,
          oceanConfig?.seaIce?.snow ? precipitation.snowfallKgPerM2?.[point] : undefined, before.seaIce.pendingBasalCoolingJPerM2[point])
          seaIce.thicknessM[point] = ice.thicknessM
          seaIce.concentration[point] = advanceSeaIceConcentration(before.seaIce.concentration[point], before.seaIce.thicknessM[point], ice.thicknessM)
          seaIce.skinTemperatureK[point] = ice.skinTemperatureK
          seaIce.snowWaterKgPerM2[point] = ice.snowWaterKgPerM2
          frozenWaterKgPerM2[point] = ice.frozenWaterKgPerM2
          iceVaporToAtmosphereKgPerM2[point] = iceVapor
          if (ice.iceWaterResidualKgPerM2 !== 0) {
            maximumIceWaterRoundoffFraction = Math.max(maximumIceWaterRoundoffFraction,
              ice.iceWaterResidualKgPerM2 / ice.iceWaterRoundoffBoundKgPerM2)
          }
          if (ice.snowResidualKgPerM2 !== 0) {
            maximumSnowWaterRoundoffFraction = Math.max(maximumSnowWaterRoundoffFraction,
              ice.snowResidualKgPerM2 / ice.snowRoundoffBoundKgPerM2)
          }
          local = ice
        } else local = slab.step(nextSlabTemperatureK[point], radiativeHeat, sensibleHeat, latentHeat)
        nextSlabTemperatureK[point] = local.temperatureK
        oceanHeatJPerM2[point] = local.storedHeatJPerM2 + (before.seaIce?.pendingBasalCoolingJPerM2[point] ?? 0)
        oceanRoundoffJPerM2[point] = local.storageRoundoffBoundJPerM2
        maximumOceanRoundoffFraction = Math.max(maximumOceanRoundoffFraction,
          Math.abs(local.storedHeatJPerM2 - local.netHeatJPerM2) / local.storageRoundoffBoundJPerM2)
      }
      for (let level = 0; level < SIGMA_LAYER_COUNT; level++) {
        const heatingWPerM2 = shortwave.layerHeatingWPerM2[level] + longwave.layerHeatingWPerM2[level]
        atmosphereNetWPerM2[point] += heatingWPerM2
        atmosphereAbsoluteWPerM2[point] += Math.abs(heatingWPerM2)
        if (layerWarming) layerWarming[level][point] = stepS * heatingWPerM2 / (dryMass[level * grid.points + point] * dryConfig.specificHeatJPerKgK)
        if (layerHeatingK && heatingWeights) {
          const weightedScale = heatingWeights[Math.floor(point / longitudeCount)] * stepS
            / (dryMass[level * grid.points + point] * dryConfig.specificHeatJPerKgK)
          layerHeatingK.shortwave[level] += weightedScale * shortwave.layerHeatingWPerM2[level]
          layerHeatingK.longwave[level] += weightedScale * longwave.layerHeatingWPerM2[level]
        }
      }
      const residual = Math.abs(topNetWPerM2[point] - surfaceNetWPerM2[point] - atmosphereNetWPerM2[point])
      maximumColumnResidualWPerM2 = Math.max(maximumColumnResidualWPerM2, residual)
    }
    const cap = seaIce && seaIceCapExchange(seaIce.thicknessM, landSurface?.mask, areaMean)
    if (cap && seaIce && slab && nextSlabTemperatureK && oceanHeatJPerM2 && oceanRoundoffJPerM2 && frozenWaterKgPerM2) {
      const { heatCapacityJPerM2K } = slab
      for (const [point, cappedThicknessM] of cap.thicknessM.entries()) {
        const meltHeat = cap.meltJPerM2[point]
        const cooling = cap.coolingJPerM2[point]
        if (meltHeat === 0 && cooling === 0) continue
        const previousTemperatureK = nextSlabTemperatureK[point]
        const availableHeat = (previousTemperatureK - seawaterFreezingTemperatureK) * heatCapacityJPerM2K
        const pending = Math.max(0, cooling - availableHeat)
        const temperatureK = Math.max(seawaterFreezingTemperatureK, previousTemperatureK - cooling / heatCapacityJPerM2K)
        const storedCapHeat = meltHeat + (temperatureK - previousTemperatureK) * heatCapacityJPerM2K - pending
        const capRoundoff = 8 * Number.EPSILON * (heatCapacityJPerM2K * previousTemperatureK + meltHeat + cooling)
        maximumOceanRoundoffFraction = Math.max(maximumOceanRoundoffFraction, Math.abs(storedCapHeat - meltHeat + cooling) / capRoundoff)
        frozenWaterKgPerM2[point] -= (seaIce.thicknessM[point] - cappedThicknessM) * seaIceDensityKgPerM3
        seaIce.thicknessM[point] = cappedThicknessM
        seaIce.pendingBasalCoolingJPerM2[point] = pending
        nextSlabTemperatureK[point] = temperatureK
        if (!seaIceCovered(cappedThicknessM)) seaIce.skinTemperatureK[point] = temperatureK
        oceanHeatJPerM2[point] += storedCapHeat
        oceanRoundoffJPerM2[point] += capRoundoff
      }
    }
    const heated = model.applyHeating(moist.dry, layerWarming ?? [], dryMass)
    const state: RadiativeAquaplanetState = { atmosphere: { ...moist, dry: heated.dry }, elapsedS: before.elapsedS + stepS,
      ...(nextSlabTemperatureK ? { slabTemperatureK: nextSlabTemperatureK } : {}), ...(seaIce ? { seaIce } : {}), ...(land ? { land } : {}),
      ...(nextCloudLiquidMassFraction && layerCloudFraction ? { radiationCloudHistory: {
        layerFraction: layerCloudFraction.map(field => field.slice()), liquidMassFraction: nextCloudLiquidMassFraction,
      } } : {}) }
    return {
      state,
      ...(cloudStage ? { cloudStage } : {}),
      ...(layerHeatingK ? { layerHeatingK } : {}),
      fields: { absorbedSolarWPerM2, outgoingLongwaveWPerM2, topNetWPerM2, surfaceNetWPerM2, cloudCover, layerCloudFraction,
        ...(early ? { radiationLayerCloudFraction: before.radiationCloudHistory!.layerFraction } : {}),
        evaporationKgPerM2: surfaceTransfers.waterToAtmosphereKgPerM2, ...result.precipitation,
        ...(iceVaporToAtmosphereKgPerM2 ? { iceVaporToAtmosphereKgPerM2 } : {}),
        ...(landFluxes ? { runoffKgPerM2: landFluxes.runoffKgPerM2 } : {}) },
      budget: { ...result.budget, radiation: { ...(preRainRadiationBudget ?? heated.budget),
        atmosphericHeatJPerM2: areaMean(atmosphereNetWPerM2) * stepS,
        atmosphericAbsoluteHeatJPerM2: areaMean(atmosphereAbsoluteWPerM2) * stepS,
        surfaceRadiativeHeatJPerM2: areaMean(surfaceNetWPerM2) * stepS,
        absorbedSolarWPerM2: areaMean(absorbedSolarWPerM2), outgoingLongwaveWPerM2: areaMean(outgoingLongwaveWPerM2),
        maximumColumnResidualWPerM2,
        ...(cloudCover ? { meanCloudCover: areaMean(cloudCover) } : {}),
      }, ...(oceanHeatJPerM2 && oceanRoundoffJPerM2 ? { ocean: {
        storedHeatJPerM2: areaMean(oceanHeatJPerM2), storageRoundoffBoundJPerM2: areaMean(oceanRoundoffJPerM2),
        maximumOceanRoundoffFraction,
        ...(frozenWaterKgPerM2 && iceVaporToAtmosphereKgPerM2 ? { frozenWaterKgPerM2: areaMean(frozenWaterKgPerM2),
          iceVaporToAtmosphereKgPerM2: areaMean(iceVaporToAtmosphereKgPerM2), maximumIceWaterRoundoffFraction,
          maximumSnowWaterRoundoffFraction,
          capMeltJPerM2: cap ? areaMean(cap.meltJPerM2) : 0,
          capCoolingJPerM2: cap ? areaMean(cap.coolingJPerM2) : 0,
          pendingBasalCoolingJPerM2: areaMean(seaIce!.pendingBasalCoolingJPerM2),
          appliedBasalCoolingJPerM2: areaMean(before.seaIce!.pendingBasalCoolingJPerM2) } : {}),
      } } : {}), ...(landFluxes ? { land: {
        runoffKgPerM2: areaMean(landFluxes.runoffKgPerM2), storedWaterKgPerM2: areaMean(landFluxes.storedWaterKgPerM2),
        netWaterKgPerM2: areaMean(landFluxes.netWaterKgPerM2), storedHeatJPerM2: areaMean(landFluxes.storedHeatJPerM2),
        netHeatJPerM2: areaMean(landFluxes.netHeatJPerM2), heatRoundoffBoundJPerM2: areaMean(landFluxes.heatRoundoffBoundJPerM2),
        maximumLandWaterResidualKgPerM2, maximumLandHeatRoundoffFraction,
      } } : {}) },
    }
  }

  return {
    core, waterBudget: model.waterBudget, landMask: landSurface?.mask.slice(), prepareStockRadiation, advanceStockColumnPhysics,
    advanceStockColumnPhysicsWithRadiation,
    advanceStockColumnPhysicsOnGpu, stockGpuRadiationConstants, stockGpuCloudSettings, sampleSunlight,
    /** Seed the atmosphere and the configured surface reservoirs and radiation history. */
    initialState: (): RadiativeAquaplanetState => {
      const state = { atmosphere: model.initialState(), elapsedS: 0,
        ...(stockRadiationOrder ? { radiationCloudHistory: { layerFraction: layerGrids(), liquidMassFraction: layerGrids() } } : {}),
        ...(landSurface ? { land: landSurface.initialState() } : {}),
        ...(initialSlabTemperatureK ? { slabTemperatureK: initialSlabTemperatureK.slice() } : {}),
        ...(initialIceThicknessM && initialSlabTemperatureK ? { seaIce: { thicknessM: initialIceThicknessM.slice(),
          skinTemperatureK: initialSlabTemperatureK.slice(), snowWaterKgPerM2: new Float64Array(grid.points),
          pendingBasalCoolingJPerM2: new Float64Array(grid.points),
          concentration: initialIceThicknessM.map(depth => Number(seaIceCovered(depth))) } } : {}) }
      surfaceBoundary(state)
      return state
    },
    /** Advance a complete radiative aquaplanet step with the model's regular dynamics. */
    step(state: RadiativeAquaplanetState, stepS: number) {
      const surface = surfaceBoundary(state)
      const early = prepareRadiation(state, stepS, surface)
      return finish(model.step(state.atmosphere, stepS, surface.temperatureK, surface.iceWaterKgPerM2, surface.land, early?.prepare),
        state, stepS, surface, early)
    },
    /** Advance the radiative aquaplanet with supplied dynamics and optional spectral vapor transport. */
    async stepWithDynamics(state: RadiativeAquaplanetState, dynamics: AsyncMoistDynamics, vaporTransport?: AsyncVaporTransport,
      currentVaporForPhysics?: Float64Array) {
      const surface = surfaceBoundary(state)
      const early = prepareRadiation(state, dynamics.stepS, surface, currentVaporForPhysics)
      return finish(await model.stepWithDynamics(state.atmosphere, dynamics, surface.temperatureK, surface.iceWaterKgPerM2, surface.land,
        vaporTransport, early?.prepare, currentVaporForPhysics), state, dynamics.stepS, surface, early)
    },
  }
}
