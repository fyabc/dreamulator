import type { LiquidCloudAlbedoFit } from './cloudShortwave'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import type { KuoSupplyPartition } from './kuoConvection'
import type { LandSurfaceConfig } from './landSurface'
import { LATENT_HEAT_J_PER_KG, saturationMixingRatioKgPerKg } from './moistColumn'
import { createPairedColdStart } from './pairedColdStart'
import { t21PrecipitationEvaporationFraction } from './precipitationPhase'
import { createT21RadiativeAquaplanet } from './radiativeAquaplanet'
import { seawaterFreezingTemperatureK } from './seaIce'
import { readSeasonalComparisonInput } from './seasonalComparisonInput'
import { readSharedT21SurfaceBoundary } from './sharedSurfaceBoundary'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTables } from './spectralTransform'
import type { StellarOrbit } from './stellarForcing'

export type RadiationProbeCase = 'radiative' | 'slab-ocean' | 'cloud-longwave' | 'cloud-radiation' | 'stratiform-cloud' | 'cumulus-convection'
  | 'cold-sea-ice' | 'mixed-surface'
export type AquaplanetStartup = 'warm-screen' | 'native-comparison'

const warmScreenOrbit: StellarOrbit = Object.freeze({ fluxAtSemimajorAxisWPerM2: 1361, orbitalPeriodS: 365.25 * 86_400,
  rotationRadPerS: HELD_SUAREZ_CONFIG.rotationRadPerS, eccentricity: 0, obliquityRad: 0,
  epochMeanAnomalyRad: 0, periapsisSolarLongitudeRad: 0, epochPrimeMeridianRightAscensionRad: 0 })

const nativeComparisonOrbit: StellarOrbit = Object.freeze({ ...warmScreenOrbit,
  orbitalPeriodS: 360 * 86_400, periapsisSolarLongitudeRad: Math.PI })
const nativeCarbonDioxideMoleFraction = 400e-6
const nativeWaterContinuumPerGPerCm2 = 0.024
const nativeCarbonDioxideMassFraction = nativeCarbonDioxideMoleFraction * 44.01
  / (nativeCarbonDioxideMoleFraction * 44.01 + (1 - nativeCarbonDioxideMoleFraction) * 28.97)

/** Prepare a repeatable mixed land and ocean boundary for the radiation probe. */
function mixedSurfaceProbeInput(sharedBoundary?: unknown) {
  const { grid } = createT21SpectralTables(HELD_SUAREZ_CONFIG.radiusM)
  const shared = sharedBoundary === undefined ? undefined : readSharedT21SurfaceBoundary(sharedBoundary, grid)
  const longitudeCount = grid.longitudesRad.length
  /** Read the sine of the Gaussian latitude at a grid point. */
  const sinLatitude = (point: number) => Math.sin(grid.latitudesRad[Math.floor(point / longitudeCount)])
  const land: LandSurfaceConfig = {
    mask: shared?.landMask ?? Uint8Array.from({ length: grid.points }, (_, point) => Number(Math.cos(grid.longitudesRad[point % longitudeCount]) > 0.4)),
    initialTemperatureK: Float64Array.from({ length: grid.points }, (_, point) => 292 - 36 * sinLatitude(point) ** 2),
    initialSoilWaterKgPerM2: Float64Array.from({ length: grid.points }, (_, point) => sinLatitude(point) > 0 ? 240 : 0),
    initialSnowWaterKgPerM2: Float64Array.from({ length: grid.points }, (_, point) => sinLatitude(point) > 0.7 ? 18 : 0),
  }
  const surfaceGeopotentialM2PerS2 = shared?.surfaceGeopotentialM2PerS2
    ?? Float64Array.from(land.mask, (value, point) => value * 1800 * (1 - sinLatitude(point) ** 2))
  return { land, surfaceGeopotentialM2PerS2, gravityMPerS2: shared?.gravityMPerS2 }
}

/** Configure the physics, initial state and expected diagnostics for the selected radiation probe. */
export function createRadiationProbeModel(probeCase: RadiationProbeCase = 'radiative', enableSeaIce = false, enableSnow = false,
  enablePrecipitationEvaporation = false, startup: AquaplanetStartup = 'warm-screen',
  diagnostics?: { captureVaporLedger?: boolean; captureCloudStage?: boolean; captureLayerHeating?: boolean;
    reconstructVerticalVapor?: boolean; reconstructAllVaporFaces?: boolean; moistDynamics?: boolean;
    verticalMomentumMixing?: boolean; shallowConvection?: boolean; dryConvectiveAdjustment?: boolean; kuoSupplyPartition?: KuoSupplyPartition;
    flatCloudThreshold?: boolean;
    radiationPreWetThermodynamics?: boolean;
    stockRadiationOrder?: boolean;
    cloudOpticsFit?: LiquidCloudAlbedoFit;
    land?: LandSurfaceConfig; sharedBoundary?: unknown; sharedBoundarySha256?: string; seasonalInput?: unknown }) {
  const slabOcean = probeCase !== 'radiative'
  const mixedSurface = probeCase === 'mixed-surface' ? mixedSurfaceProbeInput(diagnostics?.sharedBoundary) : undefined
  const seasonal = diagnostics?.seasonalInput === undefined ? undefined : (() => {
    if (!mixedSurface?.gravityMPerS2 || !diagnostics.sharedBoundarySha256) throw new RangeError('Seasonal comparison requires a shared boundary')
    return readSeasonalComparisonInput(diagnostics.seasonalInput, diagnostics.sharedBoundarySha256, mixedSurface.gravityMPerS2)
  })()
  const convective = probeCase === 'cumulus-convection' || seasonal !== undefined
  const cold = probeCase === 'cold-sea-ice'
  const nativeComparison = startup === 'native-comparison'
  if (nativeComparison && !(convective && enableSeaIce && enableSnow)) {
    throw new RangeError('Native comparison requires convection, sea ice and snow')
  }
  if (diagnostics?.flatCloudThreshold && !nativeComparison) {
    throw new RangeError('The flat cloud threshold is only for the native aquaplanet ablation')
  }
  const criticalRelativeHumidity = seasonal?.criticalRelativeHumidityByLayer ?? Float64Array.from(
    { length: SIGMA_LAYER_COUNT }, (_, layer) => {
      if (!nativeComparison || diagnostics?.flatCloudThreshold) return 0.8
      return layer === 0 || layer === SIGMA_LAYER_COUNT - 1 ? 0.95 : 0.85
    })
  const surfaceTemperatureK = seasonal?.initialSeaTemperatureK ?? (cold ? seawaterFreezingTemperatureK : convective ? 298 : 290)
  const dryConfig = seasonal?.dryConfig ?? (mixedSurface?.gravityMPerS2 === undefined ? HELD_SUAREZ_CONFIG
    : { ...HELD_SUAREZ_CONFIG, gravityMPerS2: mixedSurface.gravityMPerS2 })
  const land = seasonal && mixedSurface ? { mask: mixedSurface.land.mask, initialTemperatureK: seasonal.initialLandTemperatureK,
    initialSoilWaterKgPerM2: 0, snowAlbedo: seasonal.landSnowAlbedo } : mixedSurface?.land ?? diagnostics?.land
  const radiation = createT21RadiativeAquaplanet({
    orbit: seasonal?.orbit ?? (nativeComparison ? nativeComparisonOrbit : warmScreenOrbit),
    land,
    surfaceGeopotentialM2PerS2: mixedSurface?.surfaceGeopotentialM2PerS2,
    reconstructVerticalVapor: diagnostics?.reconstructVerticalVapor,
    reconstructAllVaporFaces: diagnostics?.reconstructAllVaporFaces,
    moistDynamics: diagnostics?.moistDynamics,
    kuoSupplyPartition: diagnostics?.stockRadiationOrder ? 'signed' : diagnostics?.kuoSupplyPartition,
    verticalMomentumMixing: diagnostics?.verticalMomentumMixing,
    sunlightSampling: seasonal?.sampleSunlight ?? (nativeComparison ? 'whole-minute-step-start' : 'step-midpoint'),
    radiationPreWetThermodynamics: diagnostics?.radiationPreWetThermodynamics,
    stockRadiationOrder: diagnostics?.stockRadiationOrder,
    stabilityDependentSurfaceScalars: nativeComparison || seasonal !== undefined,
    stabilityDependentBoundaryLayer: nativeComparison || seasonal !== undefined,
    tetensCondensation: nativeComparison || seasonal !== undefined,
    shortwave: seasonal?.shortwave ?? { visibleIrradianceFraction: 0.517,
      visibleSurfaceAlbedo: 0.1, nearInfraredSurfaceAlbedo: 0.1, rayleighSpectralScale: 1 },
    surfaceEmissivity: nativeComparison || seasonal ? 0.98 : 1, landSurfaceEmissivity: 1,
    carbonDioxideMassFraction: seasonal?.carbonDioxideMassFraction ?? (nativeComparison ? nativeCarbonDioxideMassFraction : 0.00061),
    ozoneMassFractionByLayer: new Float64Array(SIGMA_LAYER_COUNT),
    waterContinuumPerGPerCm2: seasonal?.waterContinuumPerGPerCm2 ?? (nativeComparison ? nativeWaterContinuumPerGPerCm2 : 0.03),
    cumulusConvection: convective,
    shallowConvection: diagnostics?.shallowConvection,
    dryConvectiveAdjustment: diagnostics?.dryConvectiveAdjustment,
    precipitationEvaporationFraction: enablePrecipitationEvaporation || seasonal ? t21PrecipitationEvaporationFraction : 0,
    ...(probeCase === 'stratiform-cloud' || convective
      ? { stratiformCloud: { criticalRelativeHumidity,
        convectiveRainfallDayS: seasonal?.convectiveCloudRainfallDayS,
        albedoFit: diagnostics?.cloudOpticsFit } } : {}),
    ...(probeCase === 'cloud-longwave' || probeCase === 'cloud-radiation' ? { prescribedCloud: {
      includeShortwave: probeCase === 'cloud-radiation',
      layerCloudFraction: Float64Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) => layer === SIGMA_LAYER_COUNT - 3 ? 0.5 : 0),
      optics: { kind: 'liquid' as const, inCloudLiquidWaterPathKgPerM2: Float64Array.from({ length: SIGMA_LAYER_COUNT },
        (_, layer) => layer === SIGMA_LAYER_COUNT - 3 ? 0.02 : 0) },
    } } : {}),
  }, dryConfig, slabOcean ? { depthM: 50, initialTemperatureK: surfaceTemperatureK,
    ...(cold || enableSeaIce || seasonal ? { seaIce: { snow: enableSnow || seasonal !== undefined,
      shortwaveAlbedo: seasonal?.seaIceAlbedo } } : {}) } : undefined, diagnostics)
  const model = { ...radiation, dryConfig, comparisonCalendar: seasonal?.stockCalendar,
    stockSpectralStepS: seasonal?.stockSpectralStepS, criticalRelativeHumidityByLayer:
    probeCase === 'stratiform-cloud' || convective ? Array.from(criticalRelativeHumidity) : undefined }
  if (!slabOcean) return model
  const { grid, analyze, analyzeVector } = model.core.transform
  if (nativeComparison || seasonal) return {
    ...model,
    /** Start a paired probe from the reference dry spectra with the prescribed surface reservoirs. */
    initialState: () => {
      const state = model.initialState()
      const start = createPairedColdStart(model.core, dryConfig, mixedSurface?.surfaceGeopotentialM2PerS2)
      return { ...state, atmosphere: { ...state.atmosphere, ...start } }
    }
  }
  const east = Float64Array.from(grid.latitudeSines.flatMap(sine => grid.longitudesRad.map(() => 14 * Math.sqrt(1 - sine ** 2))))
  const wind = analyzeVector({ east, north: new Float64Array(grid.points) })
  return {
    ...model,
    /** Seed the standard probe and initialize the configured cold ice boundary. */
    initialState: () => {
      const state = model.initialState()
      const { seaIce } = state
      if (cold && seaIce) {
        grid.latitudeSines.forEach((sine, latitude) => {
          if (Math.abs(sine) <= 0.6) return
          const start = latitude * grid.longitudesRad.length
          seaIce.thicknessM.fill(0.25, start, start + grid.longitudesRad.length)
          seaIce.concentration.fill(1, start, start + grid.longitudesRad.length)
          seaIce.skinTemperatureK.fill(surfaceTemperatureK - 9, start, start + grid.longitudesRad.length / 2)
        })
      }
      const { atmosphere } = state
      const dry = { ...atmosphere.dry,
        layers: atmosphere.dry.layers.map(layer => ({ ...layer,
          vorticity: { real: wind.vorticity.real.slice(), imaginary: wind.vorticity.imaginary.slice() },
          divergence: { real: wind.divergence.real.slice(), imaginary: wind.divergence.imaginary.slice() },
        })),
      }
      if (!convective && !cold) return { ...state, atmosphere: { ...atmosphere, dry } }
      const { gasConstantJPerKgK, specificHeatJPerKgK, referenceTemperatureK } = HELD_SUAREZ_CONFIG
      const exponent = 0.9 * gasConstantJPerKgK / specificHeatJPerKgK
      for (const [index, layer] of model.core.readGrid(dry).layers.entries()) {
        const temperatureK = Math.max(210, surfaceTemperatureK * layer.sigma ** exponent)
        dry.layers[index] = { ...dry.layers[index], temperatureAnomalyK: analyze(new Float64Array(grid.points).fill(temperatureK - referenceTemperatureK)) }
      }
      const { layers, surfacePressurePa } = model.core.readGrid(dry)
      const { dryAirMassKgPerM2 } = atmosphere.moisture
      const mixingRatioKgPerKg = dryAirMassKgPerM2.map((_, index) => {
        const point = index % grid.points
        const layerIndex = Math.floor(index / grid.points)
        const layer = layers[layerIndex]
        const seededSnow = cold && enableSnow && layerIndex === layers.length - 2 && (seaIce?.thicknessM[point] ?? 0) > 0
        return (seededSnow ? 1.08 : 0.9) * saturationMixingRatioKgPerKg(layer.temperatureK[point], layer.sigma * surfacePressurePa[point])
      })
      return { ...state, atmosphere: { ...atmosphere, dry, moisture: { dryAirMassKgPerM2, mixingRatioKgPerKg } } }
    }
  }
}

type RadiationProbeModel = ReturnType<typeof createRadiationProbeModel>
type RadiationProbeStep = ReturnType<RadiationProbeModel['step']>

/** Check the fluxes, energy and water budgets from one step of the chosen radiation case. */
export function checkRadiationStep(model: RadiationProbeModel, before: RadiationProbeStep['state'], after: RadiationProbeStep, stepS: number,
  afterGrid = model.core.readGrid(after.state.atmosphere.dry), previousWaterKgPerM2?: number) {
  const { budget, state } = after
  const { core, waterBudget } = model
  const { radiation } = budget
  const initialWater = previousWaterKgPerM2 ?? waterBudget(before.atmosphere).waterKgPerM2
  const finalWater = waterBudget(state.atmosphere, afterGrid).waterKgPerM2
  const relativeWaterResidual = Math.abs(initialWater + budget.netSeaInputKgPerM2 - budget.rainfallKgPerM2 - finalWater)
    / (initialWater + Math.abs(budget.netSeaInputKgPerM2) + budget.rainfallKgPerM2)
  const energyAtStepEnd = core.budgets(state.atmosphere.dry, afterGrid).dryEnergyJPerM2
  const drag = budget.surfaceWindStress
  const dragEnergyChange = drag ? drag.appliedHeatJPerM2 - drag.kineticLossJPerM2 : 0
  const verticalMix = budget.verticalMomentumMixing
  const verticalMixEnergyChange = verticalMix ? verticalMix.appliedHeatJPerM2 - verticalMix.kineticLossJPerM2 : 0
  const shallow = budget.shallowConvection
  const dryAdjustment = budget.dryConvectiveAdjustment
  const relativeEnergyResidual = Math.abs(energyAtStepEnd - budget.dryStageEnergyJPerM2 - budget.appliedHeatJPerM2
    - (budget.surfaceSensibleHeat?.appliedHeatJPerM2 ?? 0) - (budget.boundaryLayerMixing?.appliedHeatJPerM2 ?? 0)
    - (shallow?.appliedHeatJPerM2 ?? 0) - (dryAdjustment?.appliedHeatJPerM2 ?? 0)
    - radiation.appliedHeatJPerM2 - dragEnergyChange - verticalMixEnergyChange) / energyAtStepEnd
  const projectionResidualJPerM2 = Math.abs(radiation.projectedHeatJPerM2 - radiation.atmosphericHeatJPerM2)
  const relativeProjectionResidual = projectionResidualJPerM2 / radiation.atmosphericAbsoluteHeatJPerM2
  const storageResidualJPerM2 = Math.abs(radiation.appliedHeatJPerM2 - radiation.projectedHeatJPerM2)
  const columnResidualWPerM2 = radiation.maximumColumnResidualWPerM2
  const precipitationHeatResidualJPerM2 = Math.abs(budget.releasedHeatJPerM2 - LATENT_HEAT_J_PER_KG * budget.rainfallKgPerM2
    - (budget.precipitationPhaseHeatJPerM2 ?? 0))
  const surfaceClosureWPerM2 = Math.abs((radiation.atmosphericHeatJPerM2 + radiation.surfaceRadiativeHeatJPerM2) / stepS
    - radiation.absorbedSolarWPerM2 + radiation.outgoingLongwaveWPerM2)
  for (const [name, ledger] of [['Shallow convection', shallow], ['Dry convective adjustment', dryAdjustment]] as const) {
    if (ledger && !(ledger.maximumColumnHeatRoundoffFraction <= 1 && ledger.maximumColumnWaterRoundoffFraction <= 1
      && Math.abs(ledger.appliedHeatJPerM2 - ledger.projectedHeatJPerM2) <= ledger.storageRoundoffBoundJPerM2
      && Math.abs(ledger.projectedHeatJPerM2) <= ledger.columnHeatRoundoffAllowanceJPerM2 + 1e-12 * ledger.absoluteLayerHeatChangeJPerM2)) {
      throw new Error(`${name} redistribution budget failed at ${state.elapsedS} s: ${JSON.stringify(ledger)}`)
    }
  }
  if (!(relativeWaterResidual <= 1e-12 && relativeEnergyResidual <= 1e-12 && relativeProjectionResidual <= 1e-12
    && storageResidualJPerM2 <= radiation.storageRoundoffBoundJPerM2 && Math.max(columnResidualWPerM2, surfaceClosureWPerM2) <= 1e-10
    && budget.maximumDryMassErrorKgPerM2 <= 1e-9 && radiation.absorbedSolarWPerM2 > 0 && radiation.outgoingLongwaveWPerM2 > 0
    && precipitationHeatResidualJPerM2 <= 1e-12 * LATENT_HEAT_J_PER_KG * (budget.rainfallKgPerM2 + (budget.evaporatedPrecipitationKgPerM2 ?? 0))
    && Math.abs(radiation.appliedHeatJPerM2) > 0 && state.elapsedS === before.elapsedS + stepS)) {
    throw new Error(`Radiative budget failed at ${state.elapsedS} s: water=${relativeWaterResidual}, energy=${relativeEnergyResidual}, `
      + `projection=${relativeProjectionResidual}, storage=${storageResidualJPerM2}, column=${columnResidualWPerM2}, `
      + `surface=${surfaceClosureWPerM2}, precipitation heat=${precipitationHeatResidualJPerM2}`)
  }
  if (!drag || !(drag.relativeSolverResidual <= 2e-12 && drag.kineticLossJPerM2 >= 0 && drag.maximumStressPa >= 0
    && Math.abs(drag.workHeatJPerM2 - drag.kineticLossJPerM2) <= 5e-11 * drag.workHeatJPerM2
    && Math.abs(drag.projectedHeatJPerM2 - drag.workHeatJPerM2) <= 1e-12 * drag.workHeatJPerM2
    && Math.abs(drag.appliedHeatJPerM2 - drag.projectedHeatJPerM2) <= drag.storageRoundoffBoundJPerM2)) {
    throw new Error(`Surface wind stress work budget failed at ${state.elapsedS} s: ${JSON.stringify(drag)}`)
  }
  if (verticalMix && !(verticalMix.maximumRelativeSolverResidual <= 2e-12
    && verticalMix.columnHeatJPerM2 >= 0 && verticalMix.projectionHeatJPerM2 >= 0
    && verticalMix.angularMomentumChangePerRadiusKgPerMS
      <= 5e-11 * verticalMix.momentumTransferScaleKgPerMS + 128 * Number.EPSILON * verticalMix.momentumStorageScaleKgPerMS
    && Math.abs(verticalMix.kineticLossJPerM2 - verticalMix.workHeatJPerM2)
      <= 5e-11 * verticalMix.workHeatJPerM2 + 128 * Number.EPSILON * verticalMix.kineticEnergyScaleJPerM2
    && Math.abs(verticalMix.projectedHeatJPerM2 - verticalMix.workHeatJPerM2) <= 1e-12 * verticalMix.workHeatJPerM2
    && Math.abs(verticalMix.appliedHeatJPerM2 - verticalMix.projectedHeatJPerM2) <= verticalMix.storageRoundoffBoundJPerM2)) {
    throw new Error(`Vertical momentum work budget failed at ${state.elapsedS} s: ${JSON.stringify(verticalMix)}`)
  }
  const land = budget.land
  const totalSurfaceStorageJPerM2 = (budget.ocean?.storedHeatJPerM2 ?? 0) + (land?.storedHeatJPerM2 ?? 0)
  const ocean = budget.ocean && {
    ...budget.ocean,
    oceanHeatResidualJPerM2: Math.abs(totalSurfaceStorageJPerM2 - radiation.surfaceRadiativeHeatJPerM2
      + (budget.surfaceSensibleHeat?.netHeatJPerM2 ?? 0) + LATENT_HEAT_J_PER_KG * budget.netSeaInputKgPerM2
      + (budget.precipitationPhaseHeatJPerM2 ?? 0)),
    coupledHeatResidualWPerM2: Math.abs((totalSurfaceStorageJPerM2 + energyAtStepEnd - budget.dryStageEnergyJPerM2
      + LATENT_HEAT_J_PER_KG * (finalWater - initialWater)) / stepS - radiation.absorbedSolarWPerM2 + radiation.outgoingLongwaveWPerM2),
  }
  if (ocean && !(ocean.maximumOceanRoundoffFraction <= 1 && (ocean.maximumIceWaterRoundoffFraction ?? 0) <= 1
    && (ocean.maximumSnowWaterRoundoffFraction ?? 0) <= 1
    && ocean.oceanHeatResidualJPerM2 <= ocean.storageRoundoffBoundJPerM2 + (land?.heatRoundoffBoundJPerM2 ?? 0)
    && ocean.coupledHeatResidualWPerM2 <= 1e-6)) {
    throw new Error(`Slab ocean heat budget failed at ${state.elapsedS} s: ${JSON.stringify(ocean)}`)
  }
  if (land && !(land.maximumLandWaterResidualKgPerM2 <= 1e-12 && land.maximumLandHeatRoundoffFraction <= 1)) {
    throw new Error(`Land water or heat budget failed at ${state.elapsedS} s: ${JSON.stringify(land)}`)
  }
  return { finalWaterKgPerM2: finalWater, relativeWaterResidual, relativeEnergyResidual, relativeProjectionResidual, storageResidualJPerM2,
    surfaceClosureWPerM2, ...radiation, drag, ...(ocean ? { ocean } : {}), ...(land ? { land } : {}), ...(verticalMix ? { verticalMix } : {}),
    ...(shallow ? { shallowConvection: shallow } : {}),
    ...(dryAdjustment ? { dryConvectiveAdjustment: dryAdjustment } : {}),
    ...(budget.convectiveRainfallKgPerM2 !== undefined ? { convectiveRainfallKgPerM2: budget.convectiveRainfallKgPerM2 } : {}),
    ...(budget.snowfallKgPerM2 !== undefined ? { snowfallKgPerM2: budget.snowfallKgPerM2 } : {}),
    ...(budget.evaporatedPrecipitationKgPerM2 !== undefined ? { evaporatedPrecipitationKgPerM2: budget.evaporatedPrecipitationKgPerM2 } : {}) }
}
