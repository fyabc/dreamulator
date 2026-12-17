import { radiativePaths } from '../eps/radiativePaths.ts'
import { createStockLongwaveBoundaryPlan } from '../eps/stockLongwave.ts'
import { createStockShortwaveColumnPlan } from '../eps/stockShortwave.ts'
import { diagnoseStratiformCloud } from '../eps/stratiformCloud.ts'
import { LATENT_HEAT_J_PER_KG, saturationMixingRatioKgPerKg } from '../eps/moistColumn.ts'
import { solveEccentricAnomaly, type StellarOrbit } from '../eps/stellarForcing.ts'
import { diagnoseRotationAscent, rotationBottomFifthMean, type RotationCirculationTrial } from './rotationAscent.ts'
import { createWaveAdjustment } from './rotationHeatAdjustment.ts'
import { createRotationTemperatureModel, rotationAtmosphereRadiativeTimeS, rotationLandSensibleAdjustmentWm2,
  type RotationColumnTemperature, type RotationTemperatureInput,
  type RotationThermalForcing } from './rotationTemperaturePrototype.ts'
import { createRotationStableBoundary } from './rotationStableBoundary.ts'
import { createTemperatureProfile, interfaces, layerMassFraction, referenceSurfaceRh, relativeHumidityProfile,
  sigma as layerPressureRatio } from './rotationThermodynamics.ts'
import { createRotationWaterColumn, type RotationWaterEvaporation } from './rotationWaterColumn.ts'
import { createRotationIceResponse, rotationIceAlbedoOffset, rotationIceFromEnthalpy, rotationIceSurfaceAlbedo,
  rotationMixedLayerHeatCapacityJm2K, rotationOceanEnthalpy, type RotationSeaIceState } from './rotationSeaIce.ts'
import { seaIceSpreadThicknessM, seaIceThicknessLimitM } from './seaIcePhysics.ts'
import { seawaterFreezingTemperatureK } from '../eps/seaIce.ts'
import { solveRotationLinearHeatCycle, thermalMidpointWeight } from './rotationPeriodicHeat.ts'
import { createRotationHeatAcceleration, createRotationSteadyRelaxation } from './rotationHeatAcceleration.ts'
import { solveRotationIceColumnCycle } from './rotationPeriodicIce.ts'
import { rotationMarineThawLatentSlopeWm2K, rotationOpenWaterFreeConvectionWm2,
  rotationSteadyIceArea } from './rotationMarineEvaporation.ts'
import { rotationLandEvaporationDemand, solveRotationLandWaterCycle, steadyRotationLandWater } from './rotationLandWater.ts'
import { circularSolarPhaseMean } from './rotationSolarPhase.ts'
import { stellarShortwaveOptics } from './orogenOceanAlbedo.ts'

export interface RotationClimateInput extends Pick<RotationTemperatureInput,
  'columns' | 'landFraction' | 'meanLandHeightKm' | 'orbit' | 'gravityMs2' | 'surfacePressurePa' | 'separateLandSensibleHeat'> {
  radiusM: number
  co2MoleFraction: number
  stellarTemperatureK?: number
  useColumnHumidity?: boolean
  usePeriodicSoilStorage?: boolean
  useLowestLayerForLandSensibleHeat?: boolean
  useLandSensibleStability?: boolean
  useSynchronousDaylightTransport?: boolean
}

const dayS = 86400
const dryGas = 287.05
const sigma = 5.670374419e-8
const co2MassRatio = 0.04401 / 0.02896

/** A failed numerical closure can be retried with the simpler fast climate model. */
export class RotationClimateConvergenceError extends Error {}

function neutralSurfaceMobility(landFraction: Float64Array, scaleHeightM: number, gravityMs2: number) {
  // Use the same neutral log law and Charnock lower bound as EPS. The wind
  // in the Charnock estimate is the marine exchange reference speed.
  const heightM = -scaleHeightM * Math.log(layerPressureRatio[layerPressureRatio.length - 1])
  const neutral = (roughnessM: number) => (.4 / Math.log1p(heightM / roughnessM)) ** 2
  const landDrag = neutral(2)
  let oceanDrag = neutral(1.5e-5)
  for (let i = 0; i < 4; i++) oceanDrag = neutral(Math.max(1.5e-5, .018 * oceanDrag * 7 ** 2 / gravityMs2))
  return landFraction.map(fraction => oceanDrag / ((1 - fraction) * oceanDrag + fraction * landDrag))
}

interface ClimateBands {
  plans: ReturnType<typeof createStockLongwaveBoundaryPlan>[]
  waterBudget: ReturnType<ReturnType<typeof createRotationWaterColumn>>
  capacityKgM2: Float64Array
  marineRelativeHumidity?: Float64Array
  clouds?: Cloud[]
  water: Float64Array[]
  solar: Float64Array
  surfaceSolar: Float64Array
  sourceLayers: Float64Array[]
  latentCorrection: Float64Array
  condensationWm2: Float64Array
  maxVaporChange: number
  maxEnergyChange: number
}

type SolarSample = ReturnType<ReturnType<typeof createRotationTemperatureModel>['sample']> & {
  opticalZenithCosine?: Float64Array
}
type Cloud = ReturnType<typeof diagnoseStratiformCloud>
interface RotationRadiationReplay {
  clouds?: Cloud[]
  /** Use the moving solver's grid-mean albedo offset without re-diagnosing it from the steady skin. */
  blendedIceAlbedoOffset?: Float64Array
}
interface RotationState extends RotationColumnTemperature {
  columnWaterKgM2: Float64Array
  evaporationWm2: Float64Array
  convergence?: Float64Array
  ocean?: RotationSeaIceState[]
}

interface RotationPhaseStep {
  previous: RotationState
  seconds: number
  waterGuessKgM2?: Float64Array
  seaIceAlbedoOffset?: Float64Array
  columnProfiles?: { sourceLayers: Float64Array[]; targetVapor: Float64Array[]; capacity: Float64Array }
  oceanEvaporation?: RotationWaterEvaporation
}

/** Solve a fixed day-night climate on the supplied grid. Prescribed ice is for shortwave replay. */
export function solveSynchronousClimate(input: RotationClimateInput, landWater = false, regionalTransport = false,
  prescribedReflectingIceFraction?: Float64Array, lowLevelCirculation?: RotationCirculationTrial, diagnoseSurface = false,
  radiationReplay?: RotationRadiationReplay) {
  const { orbit } = input
  const orbitalRate = 2 * Math.PI / orbit.orbitalPeriodS
  if (Math.abs(orbit.rotationRadPerS / orbitalRate - 1) > 1e-8 ||
    Math.abs(orbit.obliquityRad) > 1e-8 || orbit.eccentricity > 1e-8) {
    throw new RangeError('Synchronous prototype requires a circular orbit with zero obliquity and 1:1 rotation')
  }
  if (prescribedReflectingIceFraction && (prescribedReflectingIceFraction.length !== input.landFraction.length
    || prescribedReflectingIceFraction.some((ice, i) => !(ice >= 0 && ice <= 1 - input.landFraction[i] + 1e-12)))) {
    throw new RangeError('Prescribed reflecting ice must fit within the ocean area of each cell')
  }
  if (lowLevelCirculation && !regionalTransport) throw new RangeError('The circulation trial requires regional transport')
  if (input.useSynchronousDaylightTransport && (!regionalTransport || !input.useColumnHumidity || !landWater)) {
    throw new RangeError('Synchronous daylight transport requires the regional land and atmosphere water budgets')
  }
  if (typeof lowLevelCirculation === 'object') {
    const { east, north } = lowLevelCirculation
    const { columns, landFraction } = input
    if ([east, north].some(field => field.length !== landFraction.length || field.some(value => !Number.isFinite(value)))) {
      throw new RangeError('Prescribed circulation must match the climate grid')
    }
    const scale = east.reduce((maximum, value, i) => Math.max(maximum, Math.abs(value), Math.abs(north[i])), 0)
    const tolerance = 1e-9 * scale
    for (const [i, value] of east.entries()) {
      const west = i % columns === 0 ? i + columns - 1 : i - 1
      const south = north[i + columns] ?? 0
      if (Math.abs(value - east[west] + north[i] - south) > tolerance || (i < columns && Math.abs(north[i]) > tolerance)) {
        throw new RangeError('Prescribed circulation must conserve dry air in every column')
      }
    }
  }
  const blendedIceAlbedoOffset = radiationReplay?.blendedIceAlbedoOffset
  if (blendedIceAlbedoOffset && (blendedIceAlbedoOffset.length !== input.landFraction.length
    || blendedIceAlbedoOffset.some((offset, i) => !(offset >= 0 && offset <= .65 * (1 - input.landFraction[i]) + 1e-12)))) {
    throw new RangeError('Prescribed ice albedo offset must fit within each grid cell')
  }
  const core = createRotationClimateCore({ ...input, steadySeaIce: true, prescribedReflectingIceFraction,
    lowLevelCirculation, blendedIceAlbedoOffset })
  const light = core.sample(0)
  const clear = core.solve(light)
  const clouds = radiationReplay?.clouds ?? core.cloudFor(light, clear.bands)
  const result = core.solve(light, clouds, undefined, undefined, 'final', landWater, regionalTransport)
  const diagnosedIceArea = rotationSteadyIceArea(input.landFraction, result.next.surfaceK)
  const surfaceBudget = diagnoseSurface ? {
    bottomHumidityKgPerKg: Float64Array.from(result.bands.water, rotationBottomFifthMean),
    bottomTemperatureK: Float64Array.from(result.bands.sourceLayers, rotationBottomFifthMean),
    vapourCapacityKgM2: result.bands.capacityKgM2,
    liftedCondensationWm2: result.bands.waterBudget.liftedCondensationWm2 ?? new Float64Array(core.area.length),
    backgroundCondensationWm2: result.bands.waterBudget.condensationWm2.map((value, i) =>
      value - (result.bands.waterBudget.liftedCondensationWm2?.[i] ?? 0)),
    surfaceShortwaveWm2: result.bands.surfaceSolar,
    surfaceLongwaveWm2: result.next.surfaceK.map((skin, i) =>
      result.bands.plans[i](result.bands.sourceLayers[i], skin).surfaceHeatingWm2),
  } : undefined
  const reflectingIce = prescribedReflectingIceFraction ?? diagnosedIceArea
  const shortwaveBudget = diagnoseSurface ? core.shortwaveBreakdown(light, result.bands, clouds,
    blendedIceAlbedoOffset ?? reflectingIce.map((ice, i) =>
      ice * (rotationIceSurfaceAlbedo(Math.min(273.16, result.next.surfaceK[i])) - .1)),
    blendedIceAlbedoOffset ? undefined : reflectingIce) : undefined
  // Isolate the immediate response of water to the evaporation law, before skin cooling and circulation feedback.
  const fixedThermalMarineProbe = diagnoseSurface && !input.useColumnHumidity
    ? createRotationClimateCore({ ...input, steadySeaIce: true, useColumnHumidity: true, lowLevelCirculation })
      .computeBands(light, result.next, result.landEvaporationWm2 ?? new Float64Array(core.area.length),
        undefined, result.state.convergence, undefined, undefined, undefined, regionalTransport).waterBudget
    : undefined
  return { area: core.area, zenith: light.zenithCosine, ...summarizePhase(result),
    nearSurfaceAirC: core.nearSurfaceAirC(result.next, result.bands),
    columnWaterKgM2: result.next.columnWaterKgM2,
    surfaceBudget, shortwaveBudget, fixedThermalMarineProbe,
    ...(result.maxEvaporationMismatchWm2 !== undefined && { maxEvaporationMismatchWm2: result.maxEvaporationMismatchWm2 }),
    seaIceFraction: diagnosedIceArea,
    clearIterations: clear.iteration, cloudyIterations: result.iteration }
}

export function createRotationClimateCore(input: RotationClimateInput & { steadySeaIce?: boolean;
  prescribedReflectingIceFraction?: Float64Array; lowLevelCirculation?: RotationCirculationTrial;
  blendedIceAlbedoOffset?: Float64Array }, landHeatCapacityJm2K?: number) {
  const { orbit } = input
  const { columns, landFraction, meanLandHeightKm, gravityMs2, surfacePressurePa, radiusM, co2MoleFraction } = input
  if (!(orbit.fluxAtSemimajorAxisWPerM2 > 0 && Number.isFinite(radiusM) && radiusM > 0
    && co2MoleFraction >= 0 && co2MoleFraction < 1 / co2MassRatio)) {
    throw new RangeError('Invalid rotation climate boundary')
  }
  const thermal = createRotationTemperatureModel({ ...input, marineEvaporation: true, landHeatCapacityJm2K })
  const { area } = thermal
  const equilibriumK = (0.7 * orbit.fluxAtSemimajorAxisWPerM2 / (4 * sigma)) ** .25
  const scaleHeightM = dryGas * equilibriumK / gravityMs2
  const prescribedFlow = typeof input.lowLevelCirculation === 'object' ? input.lowLevelCirculation : undefined
  const mobility = input.lowLevelCirculation === 'surface-drag' ? neutralSurfaceMobility(landFraction, scaleHeightM, gravityMs2) : undefined
  const pressure = Array.from(meanLandHeightKm, (km, i) =>
    surfacePressurePa * Math.exp(-1000 * km * landFraction[i] / scaleHeightM))
  const edges = pressure.map(p => Float64Array.from(interfaces, x => x * p))
  const profiles = pressure.map(createTemperatureProfile)
  const ground = layerMassFraction.length
  const ozone = new Float64Array(ground)
  const criticalRelativeHumidity = Float64Array.of(.95, .85, .85, .85, .95)
  const zero = new Float64Array(area.length)
  const airCapacity = 1004 * surfacePressurePa / gravityMs2
  const solveWater = createRotationWaterColumn(area.length / columns, columns, surfacePressurePa, 3.1 / airCapacity, area,
    input.lowLevelCirculation && 320)
  const steadyColumnHumidity = input.steadySeaIce && input.useColumnHumidity
  const shortwavePhases = new WeakMap<SolarSample, { cloud?: Cloud[];
    plans: (ReturnType<typeof createStockShortwaveColumnPlan> | undefined)[] }>()
  const { visibleIrradianceFraction, rayleighSpectralScale } = stellarShortwaveOptics(input.stellarTemperatureK ?? 5772)

  function cloudForColumn(i: number, temperature: Float64Array, water: Float64Array, condensationWm2: number,
    zenith: number, rainfallDayS: number) {
    const cloudInput = { interfacePressurePa: edges[i], layerTemperatureK: temperature,
      waterVaporMassFraction: water, criticalRelativeHumidity, gravityMPerS2: gravityMs2, dryAirGasConstantJPerKgK: dryGas }
    const cloud = diagnoseStratiformCloud(cloudInput)
    const rainfall = zenith > 0 ? condensationWm2 / LATENT_HEAT_J_PER_KG * dayS : 0
    if (rainfall > 0) {
      const convective = diagnoseStratiformCloud({ ...cloudInput,
        convection: { topLayer: 2, baseLayer: ground - 1, surfaceRainfallKgPerM2: rainfall, stepS: dayS, rainfallDayS } })
      // The minimum EPS cloud fraction fades to zero as the rain rate vanishes.
      const fraction = Math.min(1, rainfall * (rainfallDayS / dayS) / Math.exp((.05 - .245) / .125))
      for (let k = 0; k < ground; k++) {
        cloud.layerCloudFraction[k] += fraction * (convective.layerCloudFraction[k] - cloud.layerCloudFraction[k])
        cloud.inCloudLiquidWaterPathKgPerM2[k] = Math.max(cloud.inCloudLiquidWaterPathKgPerM2[k], convective.inCloudLiquidWaterPathKgPerM2[k])
      }
    }
    return cloud
  }

  function cloudFor(light: SolarSample, bands: ClimateBands, rainfallDayS = dayS,
    cloudCondensationWm2: Float64Array = bands.waterBudget.condensationWm2) {
    return bands.sourceLayers.map((layer, i) => cloudForColumn(i, layer, bands.water[i],
      cloudCondensationWm2[i], light.zenithCosine[i], rainfallDayS))
  }

  function shortwaveFor(light: SolarSample, sourceLayers: Float64Array[], water: Float64Array[],
    cloud?: Cloud[], reflectanceOffset?: Float64Array, seaIceArea?: Float64Array) {
    const zenith = light.opticalZenithCosine ?? light.zenithCosine
    let shortwave = shortwavePhases.get(light)
    if (!shortwave || shortwave.cloud !== cloud) {
      shortwave = { cloud, plans: Array.from(zenith, (mu, i) => mu > 0
        ? createStockShortwaveColumnPlan(ground, pressure[i] / gravityMs2, mu, rayleighSpectralScale, cloud?.[i]) : undefined) }
      shortwavePhases.set(light, shortwave)
    }
    const solar = new Float64Array(area.length)
    const surfaceSolar = new Float64Array(area.length)
    for (let i = 0; i < area.length; i++) {
      const plan = shortwave.plans[i]
      if (!plan) continue
      const paths = radiativePaths({ interfacePressurePa: edges[i], layerTemperatureK: sourceLayers[i],
        waterVaporMassFraction: water[i], ozoneMassFraction: ozone, gravityMPerS2: gravityMs2,
        carbonDioxideMassFraction: co2MoleFraction * co2MassRatio })
      const albedo = .1 + .1 * landFraction[i] + (reflectanceOffset?.[i] ?? 0)
      const ice = seaIceArea?.[i] ?? 0
      const land = landFraction[i]
      const iceAlbedo = ice > 0 ? .1 + (reflectanceOffset?.[i] ?? 0) / ice : .1
      const tiles = seaIceArea && (ice > 0 || (land > 0 && land < 1)) ? [
        { areaFraction: land, visibleAlbedo: .2, nearInfraredAlbedo: .2 },
        { areaFraction: (1 - land) - ice, visibleAlbedo: .1, nearInfraredAlbedo: .1 },
        { areaFraction: ice, visibleAlbedo: iceAlbedo, nearInfraredAlbedo: iceAlbedo },
      ] : undefined
      const flux = plan(paths, {
        incomingShortwaveWPerM2: light.incomingShortwaveWPerM2[i], zenithCosine: zenith[i],
        visibleIrradianceFraction, visibleSurfaceAlbedo: albedo, nearInfraredSurfaceAlbedo: albedo, rayleighSpectralScale,
      }, tiles)
      solar[i] = flux.absorbedAtTopWPerM2
      surfaceSolar[i] = flux.surfaceHeatingWPerM2
    }
    return { solar, surfaceSolar }
  }

  /** Partition absorbed flux on one set of temperatures, vapour and sun angles. */
  function shortwaveBreakdown(light: SolarSample, bands: ClimateBands, clouds?: Cloud[],
    iceOffset?: Float64Array, iceArea?: Float64Array) {
    const iceFree = shortwaveFor(light, bands.sourceLayers, bands.water, undefined, undefined, iceArea && zero)
    const clear = shortwaveFor(light, bands.sourceLayers, bands.water, undefined, iceOffset, iceArea)
    const allSky = shortwaveFor(light, bands.sourceLayers, bands.water, clouds, iceOffset, iceArea)
    return {
      absorptionWithoutIceOrCloudWm2: iceFree.solar,
      iceEffectWm2: clear.solar.map((value, i) => value - iceFree.solar[i]),
      cloudEffectWm2: allSky.solar.map((value, i) => value - clear.solar[i]),
      allSkyWm2: allSky.solar,
    }
  }

  function describeColumns(state: RotationColumnTemperature) {
    const sourceLayers = profiles.map((profile, i) => profile(state.surfaceK[i], state.airK[i]).slice())
    const targetVapor = sourceLayers.map((layers, i) => relativeHumidityProfile(layers, pressure[i]))
    const capacity = area.map((_, i) => targetVapor[i].reduce((sum, q, k) =>
      sum + q * layerMassFraction[k] * pressure[i] / (gravityMs2 * referenceSurfaceRh), 0))
    return { sourceLayers, targetVapor, capacity }
  }

  function marineEvaporationResponse(exchange: ReturnType<typeof thermal.surfaceExchange>,
    { sourceLayers, targetVapor, capacity }: NonNullable<RotationPhaseStep['columnProfiles']>,
    humidityPerWater?: Float64Array): RotationWaterEvaporation {
    const bottom = ground - 1
    return {
      dryWm2: Float64Array.from(exchange, entry => entry.latentWm2),
      saturatedWm2: Float64Array.from(exchange, entry => Math.max(0, entry.latentWm2 - entry.humidityLossWm2)),
      sensitivityWm2PerKgM2: Float64Array.from(exchange, (entry, i) => {
        if (entry.humidityLossWm2 === 0 && (!humidityPerWater || landFraction[i] === 1)) return 0
        const saturation = saturationMixingRatioKgPerKg(sourceLayers[i][bottom], layerPressureRatio[bottom] * pressure[i])
        const denominator = capacity[i] * referenceSurfaceRh * (saturation / (1 + saturation))
        if (humidityPerWater) humidityPerWater[i] = targetVapor[i][bottom] / denominator
        return entry.humidityLossWm2 * targetVapor[i][bottom] / denominator
      }),
    }
  }

  function cloudReflectiveEffect(light: SolarSample, state: RotationColumnTemperature,
    columnWaterKgM2: Float64Array, convergence: Float64Array) {
    const { sourceLayers, targetVapor, capacity } = describeColumns(state)
    const { ascent } = diagnoseRotationAscent(sourceLayers, targetVapor, pressure, capacity, convergence, area)
    const water = targetVapor.map((layers, i) =>
      layers.map(q => q * columnWaterKgM2[i] / (capacity[i] * referenceSurfaceRh)))
    const clouds = sourceLayers.map((layer, i) => {
      const liftedWm2 = LATENT_HEAT_J_PER_KG * ascent.frequencyPerS[i]
        * Math.max(0, columnWaterKgM2[i] - ascent.remainingVaporKgM2[i])
      return cloudForColumn(i, layer, water[i], liftedWm2, light.zenithCosine[i], dayS)
    })
    const all = shortwaveFor(light, sourceLayers, water, clouds).solar
    const clear = shortwaveFor(light, sourceLayers, water).solar
    return all.map((value, i) => value - clear[i])
  }

  function computeBands(light: SolarSample, state: RotationColumnTemperature, evaporationWm2: Float64Array,
    previous?: ClimateBands, convergence?: Float64Array, cloud?: Cloud[] | 'phase-cloud',
    transient?: RotationPhaseStep, reflectanceOffset?: Float64Array, regionalTransport = false,
    seaIceArea?: Float64Array): ClimateBands {
    const columnProfiles = transient?.columnProfiles ?? describeColumns(state)
    const { sourceLayers, targetVapor, capacity } = columnProfiles
    const relativeHumidityPerWater = steadyColumnHumidity ? zero.slice() : undefined
    const oceanEvaporation = relativeHumidityPerWater
      ? marineEvaporationResponse(thermal.surfaceExchange(state, zero), columnProfiles, relativeHumidityPerWater) : transient?.oceanEvaporation
    const ascent = convergence && diagnoseRotationAscent(sourceLayers, targetVapor, pressure, capacity, convergence, area,
      regionalTransport ? { columns, zenith: light.zenithCosine, separateHemispheres: true,
        lowLevel: prescribedFlow, mobility, synchronousDaylightTransport: input.useSynchronousDaylightTransport } : undefined)
    const waterBudget = solveWater(evaporationWm2, state.surfaceK, transient?.previous.columnWaterKgM2, transient?.seconds,
      previous?.waterBudget.columnWaterKgM2 ?? transient?.waterGuessKgM2 ?? transient?.previous.columnWaterKgM2,
      capacity, ascent?.ascent, oceanEvaporation)
    const marineRelativeHumidity = relativeHumidityPerWater?.map((perWater, i) =>
      Math.min(1, perWater * waterBudget.columnWaterKgM2[i]))
    const condensationWm2 = waterBudget.condensationWm2.map((value, i) =>
      ((previous?.condensationWm2[i] ?? value) + value) / 2)
    const latentCorrection = waterBudget.condensationWm2.map((value, i) => {
      const change = value - waterBudget.evaporationWm2[i]
      return ((previous?.latentCorrection[i] ?? change) + change) / 2
    })
    let maxVaporChange = 0
    let maxEnergyChange = 0
    // Carry the ice albedo from the start of the step. The end-of-step
    // enthalpy includes all the heat absorbed through that boundary.
    const ocean = transient?.previous.ocean
    const water = targetVapor.map((layers, i) => layers.map((q, k) => {
      const target = q * waterBudget.columnWaterKgM2[i] / (capacity[i] * referenceSurfaceRh)
      const prior = previous?.water[i][k] ?? target
      maxVaporChange = Math.max(maxVaporChange, Math.abs(target - prior))
      return (prior + target) / 2
    }))
    if (cloud === 'phase-cloud') {
      cloud = sourceLayers.map((layer, i) => cloudForColumn(i, layer, water[i],
        waterBudget.condensationWm2[i], light.zenithCosine[i], dayS))
    }
    const iceOffset = ocean ? Float64Array.from(ocean, (ice, i) => (1 - landFraction[i]) * rotationIceAlbedoOffset(ice))
      : transient?.seaIceAlbedoOffset
    if (input.blendedIceAlbedoOffset) {
      reflectanceOffset = input.blendedIceAlbedoOffset
      seaIceArea = undefined
    } else if (input.steadySeaIce) {
      seaIceArea = input.prescribedReflectingIceFraction ?? rotationSteadyIceArea(landFraction, state.surfaceK)
      reflectanceOffset = seaIceArea.map((ice, i) => ice * (rotationIceSurfaceAlbedo(Math.min(273.16, state.surfaceK[i])) - .1))
    }
    const { solar, surfaceSolar } = shortwaveFor(light, sourceLayers, water, cloud, reflectanceOffset ?? iceOffset, seaIceArea)
    const plans = water.map((layers, i) => {
      const clouds = cloud?.[i]
      if (light.zenithCosine[i] > 0) {
        solar[i] = ((previous?.solar[i] ?? solar[i]) + solar[i]) / 2
        surfaceSolar[i] = ((previous?.surfaceSolar[i] ?? surfaceSolar[i]) + surfaceSolar[i]) / 2
      }
      maxEnergyChange = Math.max(maxEnergyChange,
        Math.abs(solar[i] - (previous?.solar[i] ?? 0)), Math.abs(surfaceSolar[i] - (previous?.surfaceSolar[i] ?? 0)),
        Math.abs(latentCorrection[i] - (previous?.latentCorrection[i] ?? 0)),
        Math.abs(condensationWm2[i] - (previous?.condensationWm2[i] ?? 0)))
      return createStockLongwaveBoundaryPlan({ interfacePressurePa: edges[i], layerTemperatureK: sourceLayers[i],
        waterVaporMassFraction: layers, ozoneMassFraction: ozone, carbonDioxideMoleFraction: co2MoleFraction,
        gravityMPerS2: gravityMs2, waterContinuumPerGPerCm2: .024, surfaceTemperatureK: state.surfaceK[i],
        surfaceEmissivity: .98 + .02 * landFraction[i], cloud: clouds && { layerCloudFraction: clouds.layerCloudFraction,
          optics: { kind: 'liquid', inCloudLiquidWaterPathKgPerM2: clouds.inCloudLiquidWaterPathKgPerM2 } },
      }, 'isothermal')
    })
    return { plans, waterBudget, capacityKgM2: capacity, marineRelativeHumidity, clouds: cloud,
      water, solar, surfaceSolar, sourceLayers, latentCorrection, condensationWm2,
      maxVaporChange, maxEnergyChange }
  }

  function initial(): RotationState {
    return { surfaceK: zero.map(() => 289), airK: zero.map(() => 270),
      columnWaterKgM2: zero.slice(), evaporationWm2: zero.slice() }
  }

  function landEvaporationDemand(state: RotationColumnTemperature, columnWaterKgM2: Float64Array) {
    const fluxWm2 = new Float64Array(area.length)
    const slopeWm2K = new Float64Array(area.length)
    for (let i = 0; i < area.length; i++) {
      if (landFraction[i] === 0) continue
      const layerHumidity = relativeHumidityProfile(profiles[i](state.surfaceK[i], state.airK[i]), pressure[i])
      const waterAtReferenceHumidity = layerHumidity.reduce((sum, q, k) =>
        sum + q * layerMassFraction[k] * pressure[i] / gravityMs2, 0)
      const nearSurfaceHumidity = layerHumidity[ground - 1] * columnWaterKgM2[i] / waterAtReferenceHumidity
      const demand = rotationLandEvaporationDemand(state.surfaceK[i], pressure[i], nearSurfaceHumidity)
      fluxWm2[i] = demand.fluxWm2
      slopeWm2K[i] = demand.slopeWm2K
    }
    return { fluxWm2, slopeWm2K }
  }

  function solve(light: SolarSample, clouds?: Cloud[], transient?: RotationPhaseStep,
    restart?: { next: RotationState; bands: ClimateBands },
    accuracy: 'final' | 'cloud-predictor' | 'ice-spinup' = 'final', landWater = false, regionalTransport = false) {
    let guess: RotationColumnTemperature = restart?.next ?? transient?.previous ?? initial()
    const oceanResponse = transient?.previous.ocean?.map(ocean => createRotationIceResponse(ocean, transient.seconds))
    let bands = restart?.bands ?? computeBands(light, guess, transient?.previous.evaporationWm2 ?? zero, undefined,
      transient?.previous.convergence, clouds, transient)
    let landEvaporation: RotationThermalForcing['landEvaporation']
    const oceanFor = (fluxes: Float64Array | undefined) => oceanResponse?.map((evaluate, i) =>
      evaluate(landFraction[i] < 1 ? fluxes![i] : 0).state)
    function solveHeat() {
      return thermal.solveForced(bands.solar, {
        surfaceSolarWm2: bands.surfaceSolar,
        marineRelativeHumidity: bands.marineRelativeHumidity,
        landEvaporation,
        radiation: (i, skinK, airK) => bands.plans[i](profiles[i](skinK, airK), skinK),
        transport: createWaveAdjustment(area, bands.solar, light.zenithCosine, pressure, gravityMs2, radiusM),
        oceanResponse: oceanResponse && ((i, flux) => {
          const response = oceanResponse[i](flux)
          return { skinK: response.state.skinK, slopeKPerWm2: response.skinSlopeKPerWm2 }
        }),
      }, guess, bands.latentCorrection, transient)
    }
    // The clear steady solve must settle the ice edge before diagnosing clouds.
    const relaxSteady = input.useSynchronousDaylightTransport && regionalTransport && !transient
      ? createRotationSteadyRelaxation(area) : undefined
    const iterationLimit = relaxSteady ? 640 : steadyColumnHumidity || (landWater && input.separateLandSensibleHeat)
      ? 400 : landWater || input.steadySeaIce ? 200 : 100
    let maxEvaporationMismatchWm2: number | undefined
    for (let iteration = 1; iteration <= iterationLimit; iteration++) {
      const priorRain = bands.waterBudget.condensationWm2
      if (landWater) {
        const humidity = Float64Array.from(bands.water, layer => layer[ground - 1])
        landEvaporation = (i, skinK) => {
          const land = landFraction[i]
          if (land === 0) return { fluxWm2: 0, slopeWm2K: 0 }
          const demand = rotationLandEvaporationDemand(skinK, pressure[i], humidity[i])
          const soil = steadyRotationLandWater(demand.fluxWm2, priorRain[i])
          return { fluxWm2: land * soil.evaporationWm2,
            slopeWm2K: demand.fluxWm2 < priorRain[i] ? land * demand.slopeWm2K : 0 }
        }
      }
      const state = solveHeat()
      let fixedPointStepK = 0
      if (relaxSteady) {
        fixedPointStepK = relaxSteady(guess, state, iteration)
        state.convergence = createWaveAdjustment(area, bands.solar, light.zenithCosine, pressure, gravityMs2, radiusM)
          .summarize(state.surfaceK, state.airK).convergence
      }
      guess = state
      const waterSource = steadyColumnHumidity ? state.surfaceK.map((skin, i) => landEvaporation?.(i, skin).fluxWm2 ?? 0)
        : state.latentHeatWm2
      bands = computeBands(light, state, waterSource, bands, state.convergence, clouds, transient, undefined, regionalTransport)
      const vaporTolerance = accuracy === 'ice-spinup' ? 1e-4 : accuracy === 'cloud-predictor' ? 1e-5 : 1e-6
      const energyTolerance = accuracy === 'ice-spinup' ? 2 : accuracy === 'cloud-predictor' ? .3 : .05
      const maxLandWaterResidualWm2 = landEvaporation ? bands.waterBudget.condensationWm2.reduce((max, value, i) =>
        Math.max(max, Math.abs(landFraction[i] * (value - priorRain[i]))), 0) : 0
      if (fixedPointStepK < .002 && bands.maxVaporChange < vaporTolerance
        && bands.maxEnergyChange < energyTolerance && maxLandWaterResidualWm2 < .01) {
        const result = solveHeat()
        const landEvaporationWm2 = landEvaporation && result.surfaceK.map((skinK, i) => landEvaporation!(i, skinK).fluxWm2)
        const landRunoffWm2 = landEvaporationWm2 && landFraction.map((land, i) => land * priorRain[i] - landEvaporationWm2[i])
        const evaporationWm2 = steadyColumnHumidity ? bands.waterBudget.evaporationWm2 : result.latentHeatWm2
        let meanEvaporationMismatchWm2 = 0
        if (steadyColumnHumidity) {
          maxEvaporationMismatchWm2 = 0
          for (let i = 0; i < area.length; i++) {
            const mismatch = Math.abs(result.latentHeatWm2[i] - evaporationWm2[i])
            maxEvaporationMismatchWm2 = Math.max(maxEvaporationMismatchWm2, mismatch)
            meanEvaporationMismatchWm2 += mismatch * area[i]
          }
        }
        const next: RotationState = { ...result, evaporationWm2,
          columnWaterKgM2: bands.waterBudget.columnWaterKgM2, ocean: oceanFor(result.oceanFluxWm2) }
        const previousOcean = transient?.previous.ocean
        const maxOceanResidualWm2 = next.ocean && previousOcean && transient
          ? next.ocean.reduce((max, state, i) => landFraction[i] === 1 ? max : Math.max(max,
            Math.abs((rotationOceanEnthalpy(state) - rotationOceanEnthalpy(previousOcean[i])) / transient.seconds
              - result.oceanFluxWm2![i])), 0) : 0
        const latentLedger = transient ? next.columnWaterKgM2.reduce((sum, water, i) => sum + area[i] *
          (bands.latentCorrection[i] + LATENT_HEAT_J_PER_KG
            * (water - transient.previous.columnWaterKgM2[i]) / transient.seconds), 0) : 0
        const heatResidualWm2 = result.residualWm2 - latentLedger
        const budgetTolerance = accuracy === 'ice-spinup' ? .02 : accuracy === 'cloud-predictor' ? .004 : .001
        if (Math.abs(heatResidualWm2) < budgetTolerance
          && (maxEvaporationMismatchWm2 ?? 0) < energyTolerance && meanEvaporationMismatchWm2 < budgetTolerance) {
          return { state: result, bands, next, iteration, heatResidualWm2, maxOceanResidualWm2,
            landEvaporationWm2, landRunoffWm2, maxLandWaterResidualWm2, maxEvaporationMismatchWm2 }
        }
      }
    }
    const surfaceMismatch = maxEvaporationMismatchWm2 === undefined ? '' : `, evaporation mismatch ${maxEvaporationMismatchWm2} W/m²`
    throw new RotationClimateConvergenceError(`Rotation climate and vapor budget did not converge (vapor ${bands.maxVaporChange}, heat ${bands.maxEnergyChange}${surfaceMismatch})`)
  }

  function linearize(absorbed: Float64Array, zenith: Float64Array, reference: RotationColumnTemperature,
    bands: ClimateBands) {
    const redistribution = createWaveAdjustment(area, absorbed, zenith, pressure, gravityMs2, radiusM)
    return thermal.linearize(reference, (i, skinK, airK) => bands.plans[i](profiles[i](skinK, airK), skinK),
      redistribution.coefficient)
  }

  function evaluatePhase(light: SolarSample, state: RotationColumnTemperature, convergence: Float64Array,
    previousWater: Float64Array, waterGuess: Float64Array, seconds: number, clouds?: Cloud[] | 'phase-cloud',
    landEvaporation?: Float64Array, albedoOffset?: Float64Array, regionalTransport = false, seaIceArea?: Float64Array,
    liquidArea?: Float64Array, evaporationOverrideWm2?: Float64Array) {
    const columnProfiles = input.useColumnHumidity ? describeColumns(state) : undefined
    const exchange = thermal.surfaceExchange(state, columnProfiles ? zero : undefined, landEvaporation !== undefined)
    const prescribedEvaporationWm2 = evaporationOverrideWm2 ?? Float64Array.from(exchange, (entry, i) =>
      (columnProfiles ? 0 : entry.latentWm2) + (landEvaporation?.[i] ?? 0))
    const oceanEvaporation = !evaporationOverrideWm2 && columnProfiles
      ? marineEvaporationResponse(exchange, columnProfiles) : undefined
    const bands = computeBands(light, state, prescribedEvaporationWm2, undefined, convergence, clouds,
      { previous: { ...state, columnWaterKgM2: previousWater, evaporationWm2: prescribedEvaporationWm2 },
        seconds, waterGuessKgM2: waterGuess, columnProfiles, oceanEvaporation },
      albedoOffset, regionalTransport, seaIceArea)
    const { evaporationWm2 } = bands.waterBudget
    const surfaceHeatWm2 = new Float64Array(area.length)
    const airHeatWm2 = new Float64Array(area.length)
    const outgoingWm2 = new Float64Array(area.length)
    for (let i = 0; i < area.length; i++) {
      const radiation = bands.plans[i](bands.sourceLayers[i], state.surfaceK[i])
      const freeConvectionWm2 = liquidArea ? rotationOpenWaterFreeConvectionWm2(state.surfaceK[i],
        exchange[i].nearSurfaceK, pressure[i], liquidArea[i]) : 0
      // Use the same flux in both energy equations. Leave marine exchange and
      // evaporation on their original temperatures for this paired experiment.
      let landSensibleAdjustmentWm2 = 0
      if (input.useLowestLayerForLandSensibleHeat && landEvaporation && landFraction[i] > 0) {
        const bottomSigma = layerPressureRatio[ground - 1]
        const bottomK = bands.sourceLayers[i][ground - 1]
        const potentialK = bottomK * bottomSigma ** (-dryGas / 1004)
        let effectiveAirK = potentialK
        if (input.useLandSensibleStability) {
          const skinK = state.surfaceK[i]
          const heightM = -dryGas * (bottomK + potentialK) * Math.log(bottomSigma) / (2 * gravityMs2)
          const richardson = gravityMs2 * heightM * (potentialK - skinK) / (7 ** 2 * potentialK)
          const roughnessRatio = heightM / 2
          const neutral = (.4 / Math.log1p(roughnessRatio)) ** 2
          const stability = richardson > 0 ? 1 / (1 + 15 * richardson * Math.sqrt(1 + 5 * richardson))
            : 1 - 15 * richardson / (1 + 75 * neutral * Math.sqrt(-richardson * (1 + roughnessRatio)))
          effectiveAirK = skinK - stability * (skinK - potentialK)
        }
        landSensibleAdjustmentWm2 = rotationLandSensibleAdjustmentWm2(landFraction[i], state.airK[i], effectiveAirK)
      }
      const upwardWm2 = oceanEvaporation || evaporationOverrideWm2
        ? exchange[i].upwardWm2 - exchange[i].latentWm2 + evaporationWm2[i] + freeConvectionWm2
        : exchange[i].upwardWm2 + (landEvaporation?.[i] ?? 0) + freeConvectionWm2
      surfaceHeatWm2[i] = bands.surfaceSolar[i] + radiation.surfaceHeatingWm2 - upwardWm2 - landSensibleAdjustmentWm2
      airHeatWm2[i] = bands.solar[i] - bands.surfaceSolar[i] + radiation.atmosphericHeatingWm2
        + upwardWm2 + bands.latentCorrection[i] + convergence[i] + landSensibleAdjustmentWm2
      outgoingWm2[i] = radiation.outgoingAtTopWm2
    }
    return { bands, evaporationWm2, surfaceHeatWm2, airHeatWm2, outgoingWm2 }
  }

  function nearSurfaceAirC(state: RotationColumnTemperature, bands?: ClimateBands) {
    const exchange = thermal.surfaceExchange(state)
    const ground = layerPressureRatio.length - 1
    const extrapolate = layerPressureRatio[ground] ** (-dryGas / 1004)
    const frequency = Math.abs(orbit.rotationRadPerS * Math.cos(orbit.obliquityRad) - 2 * Math.PI / orbit.orbitalPeriodS)
    const diagnosedAirK = state.surfaceK.map((skin, i) => {
      const neutral = exchange[i].nearSurfaceK
      if (!bands) return neutral
      const potential = bands.sourceLayers[i][ground] * extrapolate
      if (potential <= skin) return neutral
      const downward = bands.plans[i](bands.sourceLayers[i], skin).downwardAtSurfaceWm2
      const boundary = createRotationStableBoundary(pressure[i], gravityMs2)(
        skin, potential, downward, exchange[i].sensibleWm2K, 1).boundaryAirK
      const persistence = 1 / Math.hypot(1, frequency * rotationAtmosphereRadiativeTimeS(pressure[i], gravityMs2))
      return neutral + persistence * (boundary - neutral)
    })
    // Keep the contact layer diagnostic separate from the solved radiative column.
    return thermal.surfaceC({ surfaceK: diagnosedAirK, airK: state.airK })
  }

  return { area, pressure, sample: thermal.sample, initial, solve, cloudFor, cloudReflectiveEffect, shortwaveFor, computeBands,
    linearize, evaluatePhase, shortwaveBreakdown,
    surfaceC: thermal.surfaceC, nearSurfaceAirC, landEvaporationDemand,
    landEvaporationSlope: (point: number, skinK: number) =>
      landFraction[point] * rotationLandEvaporationDemand(skinK, pressure[point], 0).slopeWm2K }
}

function movingSolarFrequency(input: RotationClimateInput, phases: number) {
  const { orbit } = input
  const orbitalRate = 2 * Math.PI / orbit.orbitalPeriodS
  const relativeRate = Math.abs(orbit.rotationRadPerS * Math.cos(orbit.obliquityRad) - orbitalRate)
  if (!Number.isInteger(phases) || phases < 12 || phases > 96
    || Math.abs(Math.sin(orbit.obliquityRad)) > 1e-8 || orbit.eccentricity > 1e-8 || !(relativeRate > 0)) {
    throw new RangeError('Moving-day prototype requires a circular, coplanar orbit and 12–96 phases')
  }
  return relativeRate
}

function periodicSoilCapacityJm2K(frequency: number) {
  return Math.sqrt(1.8 * 2.4e6 / (2 * frequency))
}

/** Compare a daily envelope while holding the much slower orbital forcing at one season. */
function seasonalSolarRate(orbit: StellarOrbit, orbitalAnchorS: number) {
  const turn = 2 * Math.PI
  const orbitalRate = turn / orbit.orbitalPeriodS
  const rawAnomaly = orbit.epochMeanAnomalyRad + orbitalRate * (orbitalAnchorS % orbit.orbitalPeriodS)
  const meanAnomaly = Math.atan2(Math.sin(rawAnomaly), Math.cos(rawAnomaly))
  const eccentricAnomaly = solveEccentricAnomaly(meanAnomaly, orbit.eccentricity)
  const distance = 1 - orbit.eccentricity * Math.cos(eccentricAnomaly)
  const eccentricityFactor = Math.sqrt(1 - orbit.eccentricity ** 2)
  const solarLongitude = orbit.periapsisSolarLongitudeRad
    + Math.atan2(eccentricityFactor * Math.sin(eccentricAnomaly), Math.cos(eccentricAnomaly) - orbit.eccentricity)
  const tilt = Math.cos(orbit.obliquityRad)
  const equatorialProjection = Math.cos(solarLongitude) ** 2 + (tilt * Math.sin(solarLongitude)) ** 2
  const rightAscensionRate = orbitalRate * eccentricityFactor * tilt / (distance ** 2 * equatorialProjection)
  const rate = orbit.rotationRadPerS - rightAscensionRate
  if (!Number.isFinite(rate) || equatorialProjection < 1e-8 || orbit.rotationRadPerS <= 0
    || Math.abs(rate) <= 20 * orbitalRate) {
    throw new RangeError('The frozen-season comparison requires a well-defined solar day much shorter than an orbit')
  }
  return rate
}

function prepareLinearRotationDay(input: RotationClimateInput, phases: number,
  options?: { iceOptics?: boolean; clearSky?: boolean; fixedReferenceOptics?: boolean;
    orbitalAnchorS?: number; useColumnHumidity?: boolean; useSurfaceDrag?: boolean }) {
  const anchor = options?.orbitalAnchorS
  const rate = anchor === undefined ? movingSolarFrequency(input, phases) : seasonalSolarRate(input.orbit, anchor)
  if (!Number.isInteger(phases) || phases < 12 || phases > 96) throw new RangeError('Expected 12–96 daily phases')
  const periodS = 2 * Math.PI / Math.abs(rate)
  const core = createRotationClimateCore({ ...input, useColumnHumidity: options?.useColumnHumidity,
    lowLevelCirculation: options?.useSurfaceDrag ? 'surface-drag' : undefined },
  input.usePeriodicSoilStorage ? periodicSoilCapacityJm2K(Math.abs(rate)) : undefined)
  const stepS = periodS / phases
  const samples: SolarSample[] = Array.from({ length: phases }, (_, i) => {
    const t = (i + .5) * stepS
    if (anchor !== undefined) return core.sample(anchor, anchor + t * rate / input.orbit.rotationRadPerS)
    const centre = core.sample(t)
    const quarter = core.sample(t + periodS / 4)
    // Retain the midpoint's illuminated hemisphere for circulation and cloud diagnostics.
    return { ...centre, ...circularSolarPhaseMean(centre.zenithCosine, quarter.zenithCosine,
      input.orbit.fluxAtSemimajorAxisWPerM2, Math.PI / phases) }
  })
  const meanIncoming = new Float64Array(core.area.length)
  const weightedZenith = new Float64Array(core.area.length)
  for (const sample of samples) {
    const opticalZenith = sample.opticalZenithCosine ?? sample.zenithCosine
    for (let i = 0; i < meanIncoming.length; i++) {
      meanIncoming[i] += sample.incomingShortwaveWPerM2[i] / phases
      weightedZenith[i] += sample.incomingShortwaveWPerM2[i] * Math.max(0, opticalZenith[i]) / phases
    }
  }
  const zenith = weightedZenith.map((value, i) => meanIncoming[i] > 0 ? value / meanIncoming[i] : 0)
  const mean: SolarSample = { ...samples[0], incomingShortwaveWPerM2: meanIncoming, zenithCosine: zenith,
    opticalZenithCosine: undefined }
  const clear = core.solve(mean)
  const clouds = options?.clearSky ? undefined : core.cloudFor(mean, clear.bands)
  const reference = clouds ? core.solve(mean, clouds) : clear
  const model = core.linearize(reference.bands.solar, zenith, reference.next, reference.bands)
  const forcing = { surface: [] as Float64Array[], air: [] as Float64Array[] }
  const absorbed = []
  const iceSurface: Float64Array[] = []
  const iceAir: Float64Array[] = []
  const iceReflectance = options?.iceOptics ? input.landFraction.map(land => .65 * (1 - land)) : undefined
  for (const light of samples) {
    const bands = options?.fixedReferenceOptics
      ? core.shortwaveFor(light, reference.bands.sourceLayers, reference.bands.water, clouds)
      : core.computeBands(light, reference.next, reference.next.evaporationWm2, undefined, reference.state.convergence, clouds)
    absorbed.push(bands.solar)
    forcing.surface.push(bands.surfaceSolar.map((value, i) => value - reference.bands.surfaceSolar[i]))
    forcing.air.push(bands.solar.map((value, i) =>
      (value - bands.surfaceSolar[i]) - (reference.bands.solar[i] - reference.bands.surfaceSolar[i])))
    if (iceReflectance) {
      const icy = core.computeBands(light, reference.next, reference.next.evaporationWm2,
        undefined, reference.state.convergence, clouds, undefined, iceReflectance)
      iceSurface.push(icy.surfaceSolar.map((value, i) => value - bands.surfaceSolar[i]))
      iceAir.push(icy.solar.map((value, i) => (value - bands.solar[i]) - iceSurface[iceSurface.length - 1][i]))
    }
  }
  return { core, reference: reference.next, referenceBands: reference.bands, mean, forcing, model, absorbed, samples,
    periodS, iceSurface, iceAir, clouds }
}

/** Isolate the daily thermal envelope while keeping the column water and the geometry the same. */
export function estimateSeasonalDayShortwave(input: RotationClimateInput, phases: number, orbitalAnchorS: number) {
  const { core, reference, forcing, model, samples, periodS } = prepareLinearRotationDay(input, phases,
    { orbitalAnchorS, clearSky: true, fixedReferenceOptics: true })
  const airWeights = core.area.map((area, i) => area * model.airRedistributionWm2K[i])
  const totalAirWeight = airWeights.reduce((sum, value) => sum + value, 0)
  const effects = (durationS: number) => {
    const { temperature } = solveRotationLinearHeatCycle(model, forcing, durationS, 'backward-euler')
    const mean = new Float64Array(core.area.length)
    for (const [j, light] of samples.entries()) {
      const state = { surfaceK: temperature.surface[j].map((value, i) => value + reference.surfaceK[i]),
        airK: temperature.air[j].map((value, i) => value + reference.airK[i]) }
      const airMean = state.airK.reduce((sum, value, i) => sum + airWeights[i] * value, 0) / totalAirWeight
      const convergence = state.airK.map((value, i) => model.airRedistributionWm2K[i] * (airMean - value))
      const effect = core.cloudReflectiveEffect(light, state, reference.columnWaterKgM2, convergence)
      mean.forEach((value, i) => { mean[i] = value + effect[i] / phases })
    }
    return mean
  }
  const daily = effects(dayS)
  const rotating = effects(periodS)
  return { area: core.area, solarDayDays: periodS / dayS, adjustmentWm2: rotating.map((value, i) => value - daily[i]) }
}

function solveClearRotationDay(input: RotationClimateInput, phases: number, orbitalAnchorS?: number,
  accelerateHeat = false, useColumnHumidity = false) {
  const day = prepareLinearRotationDay(input, phases, { clearSky: true, orbitalAnchorS, useColumnHumidity })
  const { core, reference, forcing, model, samples, periodS } = day
  const dt = periodS / phases
  const water = samples.map(() => reference.columnWaterKgM2)
  const weights = core.area.map((value, i) => value * model.airRedistributionWm2K[i])
  const sumWeights = weights.reduce((sum, value) => sum + value, 0)
  const meanAir = (row: Float64Array) => row.reduce((sum, value, i) => sum + value * weights[i], 0) / sumWeights
  const referenceMeanAir = meanAir(reference.airK)
  const referenceConvergence = reference.airK.map((value, i) =>
    model.airRedistributionWm2K[i] * (referenceMeanAir - value))
  // A short solar day updates only a small fraction of the atmospheric vapor
  // store in one sweep. Limit the thermal correction while that state catches up.
  const relaxation = .35 * Math.min(1, periodS / (3 * dayS))
  const limit = accelerateHeat ? 90 : 36
  const heatAcceleration = accelerateHeat ? createRotationHeatAcceleration(model, phases) : undefined
  for (let iteration = 1; iteration <= limit; iteration++) {
    const previousForcing = iteration >= 20 ? heatAcceleration?.capture(forcing) : undefined
    const { temperature, tendency } = solveRotationLinearHeatCycle(model, forcing, periodS, 'backward-euler')
    let maxWaterChangeKgM2 = 0
    let maxGlobalHeatResidualWm2 = 0
    let squaredHeatResidual = 0
    const evaluated = samples.map((sample, j) => {
      const preceding = (j + phases - 1) % phases
      const surfaceK = temperature.surface[j].map((value, i) => value + reference.surfaceK[i])
      const airK = temperature.air[j].map((value, i) => value + reference.airK[i])
      const mean = meanAir(temperature.air[j])
      const convergence = temperature.air[j].map((value, i) =>
        referenceConvergence[i] + model.airRedistributionWm2K[i] * (mean - value))
      const phase = core.evaluatePhase(sample, { surfaceK, airK }, convergence, water[preceding], water[j], dt)
      let globalHeatResidualWm2 = 0
      for (let i = 0; i < core.area.length; i++) {
        const groundResidual = phase.surfaceHeatWm2[i] - model.surfaceCapacityJm2K[i] * tendency.surface[j][i]
        const airResidual = phase.airHeatWm2[i] - model.airCapacityJm2K[i] * tendency.air[j][i]
        maxWaterChangeKgM2 = Math.max(maxWaterChangeKgM2,
          Math.abs(phase.bands.waterBudget.columnWaterKgM2[i] - water[j][i]))
        squaredHeatResidual += core.area[i] * (groundResidual ** 2 + airResidual ** 2) / phases
        globalHeatResidualWm2 += core.area[i] * (groundResidual + airResidual)
        // The update changes the right-hand side. The whole-period inverse
        // supplies the next storage and transport response at every phase.
        forcing.surface[j][i] += relaxation * groundResidual
        forcing.air[j][i] += relaxation * airResidual
      }
      maxGlobalHeatResidualWm2 = Math.max(maxGlobalHeatResidualWm2, Math.abs(globalHeatResidualWm2))
      water[j] = phase.bands.waterBudget.columnWaterKgM2
      return phase.bands
    })
    const rmsHeatResidualWm2 = Math.sqrt(squaredHeatResidual)
    const converged = maxWaterChangeKgM2 < .02 && rmsHeatResidualWm2 < .3 && maxGlobalHeatResidualWm2 < .3
    if (converged || iteration === limit) return {
      day, evaluated,
      iteration, converged, rmsHeatResidualWm2, maxGlobalHeatResidualWm2, maxWaterChangeKgM2,
    }
    if (previousForcing) heatAcceleration?.apply(previousForcing, forcing)
  }
  throw new Error('No clear-sky periodic cloud prediction was evaluated')
}

/** Predict the clear-sky cloud source fields by solving all phases together. */
export function predictRotationDayClouds(input: RotationClimateInput, phases: number,
  accelerateHeat = false, useColumnHumidity = false) {
  const { day, evaluated, ...diagnostics } = solveClearRotationDay(input, phases, undefined, accelerateHeat, useColumnHumidity)
  return { ...diagnostics, clouds: evaluated.map((bands, j) => day.core.cloudFor(day.samples[j], bands)) }
}

/** Replay the same solar angles with daily-mean and phase-dependent cloud and vapor. */
export function auditSeasonalDayShortwave(input: RotationClimateInput, phases: number, orbitalAnchorS: number) {
  const { day, evaluated, ...diagnostics } = solveClearRotationDay(input, phases, orbitalAnchorS)
  const { core, mean, samples, referenceBands, periodS } = day
  const meanFixedClouds = core.cloudFor(mean, referenceBands)
  const meanSolarDayClouds = core.cloudFor(mean, referenceBands, periodS)
  const fields = {
    meanClear: new Float64Array(core.area.length), meanFixedClock: new Float64Array(core.area.length),
    meanSolarClock: new Float64Array(core.area.length), phaseClear: new Float64Array(core.area.length),
    phaseFixedClock: new Float64Array(core.area.length), phaseSolarClock: new Float64Array(core.area.length),
    liftedFixedClock: new Float64Array(core.area.length), liftedSolarClock: new Float64Array(core.area.length),
  }
  for (let j = 0; j < phases; j++) {
    const light = samples[j]
    const bands = evaluated[j]
    const meanFlux = (cloud?: Cloud[]) => core.shortwaveFor(light, referenceBands.sourceLayers, referenceBands.water, cloud).solar
    const phaseFlux = (rainfallDayS: number, condensationWm2?: Float64Array) =>
      core.shortwaveFor(light, bands.sourceLayers, bands.water, core.cloudFor(light, bands, rainfallDayS, condensationWm2)).solar
    const lifted = bands.waterBudget.liftedCondensationWm2
    if (!lifted) throw new Error('Phase cloud comparison requires a separate upward condensation flux')
    const fluxes = {
      meanClear: meanFlux(), meanFixedClock: meanFlux(meanFixedClouds), meanSolarClock: meanFlux(meanSolarDayClouds),
      phaseClear: bands.solar, phaseFixedClock: phaseFlux(dayS), phaseSolarClock: phaseFlux(periodS),
      liftedFixedClock: phaseFlux(dayS, lifted), liftedSolarClock: phaseFlux(periodS, lifted),
    }
    for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
      const values = fluxes[key]
      fields[key].forEach((value, i) => { fields[key][i] = value + values[i] / phases })
    }
  }
  return { ...diagnostics, solarDayDays: periodS / dayS, area: core.area, fields, incomingWm2: mean.incomingShortwaveWPerM2 }
}

/** Solve a moving solar day directly around a balanced, mean-irradiance column. */
export function solveLinearPeriodicRotationClimate(input: RotationClimateInput, phases: number, orbitalAnchorS?: number) {
  const { core, reference, model, forcing, absorbed, samples, periodS } = prepareLinearRotationDay(input, phases, { orbitalAnchorS })
  const { temperature, tendency } = solveRotationLinearHeatCycle(model, forcing, periodS)
  const surfaceC = temperature.surface.map((surface, j) => core.surfaceC({
    surfaceK: surface.map((value, i) => value + reference.surfaceK[i]),
    airK: temperature.air[j].map((value, i) => value + reference.airK[i]),
  }))
  const marine = input.landFraction.map(value => 1 - value)
  let crossingArea = 0
  let belowFreezingArea = 0
  let oceanArea = 0
  for (let i = 0; i < marine.length; i++) {
    let lowest = Infinity
    let highest = -Infinity
    for (const surface of temperature.surface) {
      const value = surface[i] + reference.surfaceK[i]
      lowest = Math.min(lowest, value)
      highest = Math.max(highest, value)
    }
    const wetArea = marine[i] * core.area[i]
    oceanArea += wetArea
    if (lowest < seawaterFreezingTemperatureK) {
      if (highest >= seawaterFreezingTemperatureK) crossingArea += wetArea
      else belowFreezingArea += wetArea
    }
  }
  return { surfaceC, model, forcing, temperature, tendency, absorbed, periodS,
    insolation: samples.map(light => light.incomingShortwaveWPerM2), zenith: samples.map(light => light.zenithCosine),
    freezingCrossingOceanFraction: crossingArea / (oceanArea || 1),
    continuouslyBelowFreezingOceanFraction: belowFreezingArea / (oceanArea || 1) }
}

type RotationPhaseFeedback = 'fixed' | 'phase-water' | 'phase-cloud'

/** Solve each ocean's phase boundary, then couple its temperatures to the whole atmospheric cycle. */
export function solveIceCorrectedRotationDay(input: RotationClimateInput, phases: number, coupled = true,
  feedback: RotationPhaseFeedback = 'fixed', phaseClouds?: Cloud[][], landWater = false, regionalTransport = false,
  separateShortwaveTiles = false, separateSkinTemperatures = false, marineFreeConvection = false,
  useColumnHumidity = false, useSurfaceDrag = false, diagnosePhases = false, diagnoseTiming = false) {
  const phased = feedback !== 'fixed'
  if (phased && !coupled) throw new RangeError('Phase water requires the coupled heat cycle')
  if (landWater && !phased) throw new RangeError('Land water requires the phase water cycle')
  if (regionalTransport && !phased) throw new RangeError('Regional transport requires the phase water cycle')
  if (separateShortwaveTiles && !phased) throw new RangeError('The shortwave tiles require the phase radiation cycle')
  if (marineFreeConvection && !phased) throw new RangeError('Marine free convection requires the coupled phase cycle')
  if (useSurfaceDrag && !regionalTransport) throw new RangeError('The circulation trial requires regional transport')
  const landFraction = input.landFraction.map(land => Math.abs(1 - land) < 1e-12 ? 1 : land)
  const day = prepareLinearRotationDay({ ...input, landFraction }, phases, { iceOptics: true, useColumnHumidity, useSurfaceDrag })
  const { core, reference, forcing, samples, periodS, iceSurface, iceAir } = day
  const open = solveRotationLinearHeatCycle(day.model, forcing, periodS, 'backward-euler').temperature
  // Precondition surface evaporation using the wet-surface slope. The phase residual
  // still uses the actual moisture-limited flux, so the converged equations are unchanged.
  const model = landWater ? { ...day.model, surfaceLossWm2K: day.model.surfaceLossWm2K.map((loss, i) => {
    // The mixed column already resolves sea ice and land heat storage together.
    // Keep its thermal response free of the upper bound for wet soil on land.
    if (marineFreeConvection && landFraction[i] < 1) return loss
    const slope = open.surface.reduce((max, row) =>
      Math.max(max, core.landEvaporationSlope(i, row[i] + reference.surfaceK[i])), 0)
    for (let j = 0; j < phases; j++) forcing.surface[j][i] += slope * open.surface[j][i]
    return loss + slope
  }) } : day.model
  const ocean = landFraction.map(land => 1 - land)
  const airModel = { ...model, surfaceToAirWm2K: model.surfaceToAirWm2K.map((value, i) => ocean[i] > 0 ? 0 : value) }
  const shape = () => Array.from({ length: phases }, () => new Float64Array(ocean.length))
  const seaIceThicknessM = shape()
  const seaIceFraction = shape()
  const oceanEnthalpy = shape()
  const iceCapHeat = shape()
  const iceAlbedoShare = shape()
  const incidentIceArea = separateShortwaveTiles ? shape() : undefined
  const surface = shape()
  const airForcing = shape()
  const energy = new Float64Array(ocean.length)
  const skin = reference.surfaceK.slice()
  const dt = periodS / phases
  const heatToleranceWm2 = .05
  const airWeights = core.area.map((value, i) => value * model.airRedistributionWm2K[i])
  const sumAirWeights = airWeights.reduce((sum, value) => sum + value, 0)
  const airMeanOf = (row: Float64Array) => row.reduce((sum, value, i) => sum + airWeights[i] * value, 0) / sumAirWeights
  let phaseWater = phased ? samples.map(() => reference.columnWaterKgM2) : undefined
  let phaseFluxes: ReturnType<typeof updatePhaseFeedback> | undefined
  let phaseFeedbackConverged = false
  let atmosphere = open
  let shots = 0
  let iterations = 0
  let maxColumnDriftWm2 = Infinity
  let failedArea = 0
  let maxColumnPhaseResidualWm2 = 0
  let maxCouplingResidualWm2 = Infinity
  const limit = input.useLowestLayerForLandSensibleHeat ? 320 : marineFreeConvection ? 230 : phased ? 90 : coupled ? 40 : 1
  const heatAcceleration = marineFreeConvection ? createRotationHeatAcceleration(model, phases) : undefined

  function surfaceStorageWm2(phase: number, preceding: number, i: number) {
    return (ocean[i] * (oceanEnthalpy[phase][i] - oceanEnthalpy[preceding][i])
      + (model.surfaceCapacityJm2K[i] - ocean[i] * rotationMixedLayerHeatCapacityJm2K)
        * (surface[phase][i] - surface[preceding][i])) / dt
  }

  function phaseHeatResidual(phase: number, preceding: number, i: number, airMean: number) {
    const storageSurface = surfaceStorageWm2(phase, preceding, i)
    const storageAir = model.airCapacityJm2K[i] * (atmosphere.air[phase][i] - atmosphere.air[preceding][i]) / dt
    const surfaceResidual = (phaseFluxes?.targetSurface[phase][i] ?? forcing.surface[phase][i])
      + iceSurface[phase][i] * iceAlbedoShare[phase][i]
      - model.surfaceLossWm2K[i] * surface[phase][i] + model.airToSurfaceWm2K[i] * atmosphere.air[phase][i] - storageSurface
      + iceCapHeat[phase][i]
    const airResidual = (phaseFluxes?.targetAir[phase][i] ?? forcing.air[phase][i]) + iceAir[phase][i] * iceAlbedoShare[phase][i]
      - model.airLossWm2K[i] * atmosphere.air[phase][i] + model.surfaceToAirWm2K[i] * surface[phase][i] - storageAir
      + model.airRedistributionWm2K[i] * (airMean - atmosphere.air[phase][i])
    return { surfaceResidual, airResidual }
  }

  function heatLedgerClosed() {
    for (let j = 0; j < phases; j++) {
      const preceding = (j + phases - 1) % phases
      const airMean = airMeanOf(atmosphere.air[j])
      for (let i = 0; i < ocean.length; i++) {
        const { surfaceResidual, airResidual } = phaseHeatResidual(j, preceding, i, airMean)
        if (!(Math.max(Math.abs(surfaceResidual), Math.abs(airResidual)) < heatToleranceWm2)) return false
      }
    }
    return true
  }

  // The periodic heat solver retains its inexpensive linear response. Evaluate
  // the remaining nonlinear terms on the current phase fields and feed them
  // back as an additive forcing. Keep the implicit ice-albedo response.
  function updatePhaseFeedback(previousWater: Float64Array[], previousRain?: Float64Array[]) {
    const water = previousWater.slice()
    let maxWaterChangeKgM2 = 0
    const outgoingWm2 = shape()
    const evaporationWm2: Float64Array[] = shape()
    const targetSurface = shape()
    const targetAir = shape()
    const thawSlope = useColumnHumidity ? shape() : undefined
    const states = samples.map((_, j) => ({
      surfaceK: surface[j].map((value, i) => value + reference.surfaceK[i]),
      airK: atmosphere.air[j].map((value, i) => value + reference.airK[i]),
    }))
    const soil = landWater ? { evaporation: shape(), runoff: shape(), water: shape(), evaporationSlope: shape() } : undefined
    if (soil && previousRain) {
      const demand = states.map((state, j) => core.landEvaporationDemand(state, water[j]))
      for (let i = 0; i < landFraction.length; i++) {
        const fraction = landFraction[i]
        if (fraction === 0) continue
        const cycle = solveRotationLandWaterCycle(Float64Array.from(demand, row => row.fluxWm2[i]),
          Float64Array.from(previousRain, row => row[i]), dt)
        for (let j = 0; j < phases; j++) {
          soil.evaporation[j][i] = cycle.evaporationWm2[j] * fraction
          soil.runoff[j][i] = cycle.runoffWm2[j] * fraction
          soil.water[j][i] = cycle.waterKgM2[j] * fraction
          const potential = demand[j].fluxWm2[i]
          if (potential > 0) soil.evaporationSlope[j][i] = fraction * demand[j].slopeWm2K[i]
            * cycle.evaporationWm2[j] / potential
        }
      }
    }
    let maxLandWaterResidualWm2 = 0
    let maxIceCapResidualWm2 = 0
    const bandsByPhase = samples.map((sample, j) => {
      const preceding = (j + phases - 1) % phases
      const state = states[j]
      const mean = airMeanOf(state.airK)
      const meanPerturbation = airMeanOf(atmosphere.air[j])
      const convergence = state.airK.map((value, i) => model.airRedistributionWm2K[i] * (mean - value))
      const iceOffset = iceAlbedoShare[j].map((share, i) => .65 * ocean[i] * share)
      const liquidArea = marineFreeConvection
        ? ocean.map((fraction, i) => Math.max(0, fraction - seaIceFraction[preceding][i])) : undefined
      const phase = core.evaluatePhase(sample, state, convergence, water[preceding], water[j], dt,
        phaseClouds?.[j] ?? (feedback === 'phase-cloud' ? feedback : day.clouds), soil?.evaporation[j], iceOffset, regionalTransport,
        incidentIceArea?.[j], liquidArea)
      const { bands } = phase
      evaporationWm2[j] = phase.evaporationWm2
      outgoingWm2[j] = phase.outgoingWm2
      const meltHeat = iceCapHeat[j].reduce((sum, value, i) => sum + core.area[i] * value, 0)
      const capacity = meltHeat > 0
        ? seaIceThicknessM[j].map((thickness, i) => ocean[i] * Math.max(0, seaIceThicknessLimitM - thickness)) : undefined
      const totalCapacity = capacity?.reduce((sum, value, i) => sum + core.area[i] * value, 0) ?? 0
      if (meltHeat > 0 && totalCapacity === 0) throw new Error('No remaining ocean capacity for ice cap heat exchange')
      let iceExchangeResidualWm2 = 0
      for (let i = 0; i < ocean.length; i++) {
        if (thawSlope && ocean[i] > 0) {
          const marineLatentWm2 = Math.max(0, phase.evaporationWm2[i] - (soil?.evaporation[j][i] ?? 0))
          thawSlope[j][i] = rotationMarineThawLatentSlopeWm2K(state.surfaceK[i], marineLatentWm2)
        }
        const deltaSurface = surface[j][i]
        const deltaAir = atmosphere.air[j][i]
        const compensatingCooling = capacity ? -meltHeat * (capacity[i] / totalCapacity) : 0
        iceExchangeResidualWm2 += core.area[i] * (iceCapHeat[j][i] + compensatingCooling)
        targetSurface[j][i] = phase.surfaceHeatWm2[i] + compensatingCooling + model.surfaceLossWm2K[i] * deltaSurface
          - model.airToSurfaceWm2K[i] * deltaAir - iceSurface[j][i] * iceAlbedoShare[j][i]
        targetAir[j][i] = phase.airHeatWm2[i] + model.airLossWm2K[i] * deltaAir - model.surfaceToAirWm2K[i] * deltaSurface
          - model.airRedistributionWm2K[i] * (meanPerturbation - deltaAir) - iceAir[j][i] * iceAlbedoShare[j][i]
        maxWaterChangeKgM2 = Math.max(maxWaterChangeKgM2,
          Math.abs(bands.waterBudget.columnWaterKgM2[i] - water[j][i]))
        if (soil) maxLandWaterResidualWm2 = Math.max(maxLandWaterResidualWm2,
          Math.abs(landFraction[i] * bands.waterBudget.condensationWm2[i] - soil.evaporation[j][i] - soil.runoff[j][i]
            - LATENT_HEAT_J_PER_KG * (soil.water[j][i] - soil.water[preceding][i]) / dt))
      }
      maxIceCapResidualWm2 = Math.max(maxIceCapResidualWm2, Math.abs(iceExchangeResidualWm2))
      water[j] = bands.waterBudget.columnWaterKgM2
      return { solar: bands.solar, waterBudget: bands.waterBudget, radiativeBands: bands }
    })
    return { water, bandsByPhase, outgoingWm2, evaporationWm2, targetSurface, targetAir, maxWaterChangeKgM2,
      thawSlope, soil, maxLandWaterResidualWm2, maxIceCapResidualWm2 }
  }

  for (let sweep = 0; sweep < limit; sweep++) {
    // Let ice boundaries settle before extrapolating the slower coupled response.
    const previousHeat = sweep >= 70 ? heatAcceleration?.capture(forcing, atmosphere) : undefined
    iterations++
    maxColumnDriftWm2 = 0
    failedArea = 0
    maxColumnPhaseResidualWm2 = 0
    for (let i = 0; i < ocean.length; i++) {
      if (ocean[i] === 0) {
        for (let j = 0; j < phases; j++) {
          surface[j][i] = atmosphere.surface[j][i]
          airForcing[j][i] = forcing.air[j][i]
        }
        continue
      }
      // Add equal terms at the previous phase temperature. The extra slope
      // acts only during the shooting solve and cancels at convergence.
      const extraSurfaceLossWm2K = phaseFluxes?.thawSlope && Float64Array.from(phaseFluxes.thawSlope, row => row[i])
      const cycle = solveRotationIceColumnCycle({
        seconds: periodS / phases, oceanFraction: ocean[i], referenceSkinK: reference.surfaceK[i],
        landCapacityJm2K: Math.max(0, model.surfaceCapacityJm2K[i] - ocean[i] * rotationMixedLayerHeatCapacityJm2K),
        surfaceLossWm2K: model.surfaceLossWm2K[i],
        extraSurfaceLossWm2K,
        surfaceForcingWm2: Float64Array.from(forcing.surface,
          (row, j) => row[i] + model.airToSurfaceWm2K[i] * atmosphere.air[j][i]
            + (extraSurfaceLossWm2K?.[j] ?? 0) * surface[j][i]),
        iceSurfaceDifferenceWm2: Float64Array.from(iceSurface, row => row[i]),
        separateSkinTemperatures,
        limitIceThickness: marineFreeConvection,
      }, skin[i], energy[i])
      shots += cycle.shots
      energy[i] = cycle.energyJm2
      skin[i] = cycle.phases[phases - 1].state.skinK
      maxColumnDriftWm2 = Math.max(maxColumnDriftWm2, cycle.driftWm2)
      if (!cycle.closed) failedArea += core.area[i] * ocean[i]
      for (let j = 0; j < phases; j++) {
        const phase = cycle.phases[j]
        surface[j][i] = phase.surfaceK - reference.surfaceK[i]
        seaIceThicknessM[j][i] = phase.state.thicknessM
        seaIceFraction[j][i] = ocean[i] * Math.min(1, phase.state.thicknessM / seaIceSpreadThicknessM)
        oceanEnthalpy[j][i] = rotationOceanEnthalpy(phase.state)
        iceCapHeat[j][i] = ocean[i] * phase.meltHeatWm2
        iceAlbedoShare[j][i] = phase.iceAlbedoShare
        if (incidentIceArea) incidentIceArea[j][i] = ocean[i] * Math.min(1, phase.previousThicknessM / seaIceSpreadThicknessM)
        airForcing[j][i] = forcing.air[j][i] + model.surfaceToAirWm2K[i] * surface[j][i]
          + iceAir[j][i] * phase.iceAlbedoShare
        maxColumnPhaseResidualWm2 = Math.max(maxColumnPhaseResidualWm2, Math.abs(phase.residualWm2))
      }
    }
    if (phaseWater) phaseFluxes = updatePhaseFeedback(phaseWater,
      phaseFluxes?.bandsByPhase.map(bands => bands.waterBudget.condensationWm2))
    const adjusted = solveRotationLinearHeatCycle(airModel, { surface: forcing.surface, air: airForcing },
      periodS, 'backward-euler').temperature
    maxCouplingResidualWm2 = adjusted.air.reduce((max, row, j) => row.reduce((larger, value, i) =>
      Math.max(larger, Math.abs((value - atmosphere.air[j][i]) * model.airToSurfaceWm2K[i])), max), 0)
    if (!coupled) break
    if (phaseFluxes) {
      let maxForcingErrorWm2 = 0
      for (let j = 0; j < phases; j++) {
        for (let i = 0; i < ocean.length; i++) {
          maxForcingErrorWm2 = Math.max(maxForcingErrorWm2,
            Math.abs(phaseFluxes.targetSurface[j][i] - forcing.surface[j][i]),
            Math.abs(phaseFluxes.targetAir[j][i] - forcing.air[j][i]))
        }
      }
      phaseFeedbackConverged = maxForcingErrorWm2 < heatToleranceWm2 && phaseFluxes.maxWaterChangeKgM2 < .01
        && phaseFluxes.maxLandWaterResidualWm2 < .05 && maxCouplingResidualWm2 < .01 && failedArea === 0 && heatLedgerClosed()
      if (phaseFeedbackConverged || sweep === limit - 1) break
      phaseWater = phaseFluxes.water
      for (let j = 0; j < phases; j++) {
        for (let i = 0; i < ocean.length; i++) {
          let surfaceRelaxation = .35
          if (phaseFluxes.soil && landFraction[i] > 0) {
            // The cycle inverse uses a fixed wet-land slope. Correct its gain
            // where the current phase is dry or frozen, without changing the flux equation.
            const landStorage = (model.surfaceCapacityJm2K[i] - ocean[i] * rotationMixedLayerHeatCapacityJm2K) / dt
            const phaseLoss = day.model.surfaceLossWm2K[i] + phaseFluxes.soil.evaporationSlope[j][i]
            surfaceRelaxation = Math.min(.85, .35 * (landStorage + model.surfaceLossWm2K[i]) / (landStorage + phaseLoss))
          }
          forcing.surface[j][i] += surfaceRelaxation * (phaseFluxes.targetSurface[j][i] - forcing.surface[j][i])
          const airCorrection = .35 * (phaseFluxes.targetAir[j][i] - forcing.air[j][i])
          forcing.air[j][i] += airCorrection
          if (marineFreeConvection) airForcing[j][i] += airCorrection
        }
      }
    } else if (maxCouplingResidualWm2 < .01 || sweep === limit - 1) {
      atmosphere = adjusted
      for (let j = 0; j < phases; j++) {
        for (let i = 0; i < ocean.length; i++) {
          if (ocean[i] === 0) surface[j][i] = adjusted.surface[j][i]
        }
      }
      break
    }
    // Refresh the predictor with the latest exchange after an ice boundary changes.
    const next = marineFreeConvection ? solveRotationLinearHeatCycle(airModel, { surface: forcing.surface, air: airForcing },
      periodS, 'backward-euler').temperature : adjusted
    const nextAtmosphere = { surface: next.surface,
      air: next.air.map((row, j) => row.map((value, i) => (value + atmosphere.air[j][i]) / 2)) }
    if (previousHeat) heatAcceleration?.apply(previousHeat, forcing, nextAtmosphere)
    atmosphere = nextAtmosphere
  }
  let maxHeatLedgerResidualWm2 = 0
  let maxAirLedgerResidualWm2 = 0
  let maxGlobalHeatLedgerResidualWm2 = 0
  let surfaceResidualSquared = 0
  let airResidualSquared = 0
  let maxWaterCycleResidualWm2 = 0
  const heatLedgerByPhaseWm2 = []
  for (let j = 0; j < phases; j++) {
    const preceding = (j + phases - 1) % phases
    const airMean = airMeanOf(atmosphere.air[j])
    let surfaceLedgerWm2 = 0
    let airLedgerWm2 = 0
    let waterResidualWm2 = 0
    for (let i = 0; i < ocean.length; i++) {
      const { surfaceResidual, airResidual } = phaseHeatResidual(j, preceding, i, airMean)
      surfaceLedgerWm2 += core.area[i] * surfaceResidual
      airLedgerWm2 += core.area[i] * airResidual
      surfaceResidualSquared += core.area[i] * surfaceResidual ** 2 / phases
      airResidualSquared += core.area[i] * airResidual ** 2 / phases
      if (phaseFluxes) {
        const waterStorageWm2 = LATENT_HEAT_J_PER_KG * (phaseFluxes.water[j][i] - phaseFluxes.water[preceding][i]) / dt
        waterResidualWm2 += core.area[i] * (phaseFluxes.evaporationWm2[j][i]
          - phaseFluxes.bandsByPhase[j].waterBudget.condensationWm2[i] - waterStorageWm2)
      }
      maxHeatLedgerResidualWm2 = Math.max(maxHeatLedgerResidualWm2, Math.abs(surfaceResidual))
      maxAirLedgerResidualWm2 = Math.max(maxAirLedgerResidualWm2, Math.abs(airResidual))
    }
    const global = surfaceLedgerWm2 + airLedgerWm2 + waterResidualWm2
    heatLedgerByPhaseWm2.push({ surface: surfaceLedgerWm2, air: airLedgerWm2, water: waterResidualWm2, total: global })
    maxGlobalHeatLedgerResidualWm2 = Math.max(maxGlobalHeatLedgerResidualWm2, Math.abs(global))
    maxWaterCycleResidualWm2 = Math.max(maxWaterCycleResidualWm2, Math.abs(waterResidualWm2))
  }
  const phaseStates = surface.map((row, j) => ({
    surfaceK: row.map((value, i) => value + reference.surfaceK[i]),
    airK: atmosphere.air[j].map((value, i) => value + reference.airK[i]),
  }))
  const surfaceC = phaseStates.map(core.surfaceC)
  const nearSurfaceAirC = phaseStates.map((state, j) => core.nearSurfaceAirC(state, phaseFluxes?.bandsByPhase[j].radiativeBands))
  const midpointTemperatures = diagnoseTiming ? phaseStates.map((state, j) => {
    const preceding = (j + phases - 1) % phases
    const before = phaseStates[preceding]
    const midpoint = (start: Float64Array, end: Float64Array, capacity: Float64Array, damping: Float64Array) =>
      end.map((value, i) => {
        // Ice enthalpy is nonlinear at freeze and thaw, so retain simple interpolation there.
        const weight = seaIceFraction[j][i] > 0 || seaIceFraction[preceding][i] > 0
          ? .5 : thermalMidpointWeight(dt, capacity[i], damping[i])
        return start[i] + weight * (value - start[i])
      })
    const surfaceK = midpoint(before.surfaceK, state.surfaceK, model.surfaceCapacityJm2K, model.surfaceLossWm2K)
    const airK = midpoint(before.airK, state.airK, model.airCapacityJm2K, model.airLossWm2K)
    return { surfaceC: core.surfaceC({ surfaceK, airK }),
      nearSurfaceAirC: core.nearSurfaceAirC({ surfaceK, airK }, phaseFluxes?.bandsByPhase[j].radiativeBands) }
  }) : undefined
  const radiationAndStorage = diagnosePhases && phaseFluxes ? phaseFluxes.bandsByPhase.map(({ radiativeBands: bands }, j) => {
    const preceding = (j + phases - 1) % phases
    const iceAlbedoOffset = iceAlbedoShare[j].map((share, i) => .65 * ocean[i] * share)
    return {
      ...core.shortwaveBreakdown(samples[j], bands, bands.clouds, iceAlbedoOffset, incidentIceArea?.[j]),
      iceAlbedoOffset,
      surfaceStorageWm2: core.area.map((_, i) => surfaceStorageWm2(j, preceding, i)),
      airStorageWm2: core.area.map((_, i) => model.airCapacityJm2K[i] * (atmosphere.air[j][i] - atmosphere.air[preceding][i]) / dt),
    }
  }) : undefined
  return { surfaceC, nearSurfaceAirC, area: core.area, periodS, seaIceThicknessM, seaIceFraction, shots, iterations, maxColumnDriftWm2,
    radiationAndStorage, midpointTemperatures,
    maxColumnPhaseResidualWm2, maxCouplingResidualWm2, unclosedOceanFractionOfPlanet: failedArea,
    maxHeatLedgerResidualWm2, maxAirLedgerResidualWm2, maxGlobalHeatLedgerResidualWm2, heatLedgerByPhaseWm2,
    rmsSurfaceLedgerResidualWm2: Math.sqrt(surfaceResidualSquared),
    rmsAirLedgerResidualWm2: Math.sqrt(airResidualSquared),
    absorbed: phaseFluxes?.bandsByPhase.map(bands => bands.solar) ?? day.absorbed.map((row, j) => row.map((value, i) => value +
      (iceSurface[j][i] + iceAir[j][i]) * iceAlbedoShare[j][i])),
    ...(phaseFluxes && { outgoingWm2: phaseFluxes.outgoingWm2, evaporationWm2: phaseFluxes.evaporationWm2,
      columnWaterKgM2: phaseFluxes.water,
      condensationWm2: phaseFluxes.bandsByPhase.map(bands => bands.waterBudget.condensationWm2),
      maxWaterChangeKgM2: phaseFluxes.maxWaterChangeKgM2,
      maxWaterCycleResidualWm2, maxIceCapResidualWm2: phaseFluxes.maxIceCapResidualWm2, phaseFeedbackConverged }),
    ...(phaseFluxes?.soil && { landEvaporationWm2: phaseFluxes.soil.evaporation, landRunoffWm2: phaseFluxes.soil.runoff,
      landWaterKgM2: phaseFluxes.soil.water, maxLandWaterResidualWm2: phaseFluxes.maxLandWaterResidualWm2 }),
    zenith: samples.map(light => light.zenithCosine), insolation: samples.map(light => light.incomingShortwaveWPerM2) }
}

/** Advance a circular, zero-seasonality world through one complete moving solar day. */
export function solvePeriodicRotationClimate(input: RotationClimateInput, phases: number,
  options?: { reflectSeaIce?: boolean; diagnosticIceAlbedoOffset?: Float64Array[]; soilThermalInertia?: boolean;
    solarDayCloudAccumulation?: boolean; thermodynamicSeaIce?: boolean; diagnosticIceCycles?: number; coldOceanStart?: boolean;
    coarseIceSpinup?: boolean;
    onCloudPrediction?: (clouds: Cloud[][]) => void;
    onCycle?: (stats: { cycle: number; predictingCloud: boolean; temperatureChangeK: number;
      waterChangeKgM2: number; oceanDriftWm2: number; iceCover: number }) => void }) {
  const relativeRate = movingSolarFrequency(input, phases)
  const periodS = 2 * Math.PI / relativeRate
  const seconds = periodS / phases
  // The reactive part of the conductive admittance of a semi-infinite soil
  // column is omega * sqrt(conductivity * heat capacity / (2 * omega)).
  // Use PlaSim's reference soil to isolate the surface heat-storage error.
  const landHeatCapacityJm2K = options?.soilThermalInertia ? periodicSoilCapacityJm2K(relativeRate) : undefined
  // Remapping can leave a roundoff-sized marine fraction in a fully land cell.
  // Do not introduce an independent ice reservoir for that roundoff.
  const landFraction = options?.thermodynamicSeaIce ? input.landFraction.map(value =>
    value >= 0 && value < 1e-12 ? 0 : value <= 1 && 1 - value < 1e-12 ? 1 : value) : input.landFraction
  const core = createRotationClimateCore({ ...input, landFraction }, landHeatCapacityJm2K)
  const reflectSeaIce = options?.reflectSeaIce ?? false
  const prescribedIce = options?.diagnosticIceAlbedoOffset
  if (options?.thermodynamicSeaIce && (reflectSeaIce || prescribedIce)) {
    throw new RangeError('Prognostic sea ice and diagnostic sea-ice reflection are mutually exclusive')
  }
  const diagnosticIceCycles = options?.diagnosticIceCycles
  if (diagnosticIceCycles !== undefined && (!options?.thermodynamicSeaIce || !Number.isInteger(diagnosticIceCycles)
    || diagnosticIceCycles < 1 || diagnosticIceCycles > 48)) throw new RangeError('Invalid ice diagnostic horizon')
  if (prescribedIce && (prescribedIce.length !== phases || prescribedIce.some(field =>
    field.length !== landFraction.length || field.some(value => !(value >= 0 && value <= .8))))) {
    throw new RangeError('Invalid phase sea-ice albedo field')
  }
  const light = Array.from({ length: phases }, (_, index) => core.sample(seconds * (index + .5)))
  const oceanArea = core.area.map((value, i) => value * (1 - landFraction[i]))

  function solveCycle(initial: RotationState, clouds?: Cloud[][], seaIce?: Float64Array[]) {
    let state = initial
    const predictingCloud = !clouds
    const history: { terminal: Float64Array; residual: Float64Array }[] = []
    let previousPhases: ReturnType<typeof core.solve>[] | undefined
    let lastDrift = ''
    const cycleLimit = initial.ocean ? diagnosticIceCycles ?? 48 : 32
    let coarse = Boolean(initial.ocean && options?.coarseIceSpinup)
    for (let cycle = 1; cycle <= cycleLimit; cycle++) {
      if (cycle > cycleLimit - 6) coarse = false
      const start = state
      const results = light.map((sample, i) => {
        let result
        try {
          result = core.solve(sample, clouds?.[i], { previous: state, seconds, seaIceAlbedoOffset: seaIce?.[i] },
            previousPhases?.[i], coarse ? 'ice-spinup' : predictingCloud ? 'cloud-predictor' : 'final')
        } catch (error) {
          throw new Error(`Moving-day ${predictingCloud ? 'clear' : 'cloudy'} cycle ${cycle}, phase ${i + 1}: ${String(error)}`)
        }
        state = result.next
        return result
      })
      const temperatureChangeK = start.surfaceK.reduce((max, value, i) =>
        Math.max(max, Math.abs(state.surfaceK[i] - value), Math.abs(start.airK[i] - state.airK[i])), 0)
      const waterChangeKgM2 = start.columnWaterKgM2.reduce((max, value, i) =>
        Math.max(max, Math.abs(state.columnWaterKgM2[i] - value)), 0)
      const startOcean = start.ocean
      const endOcean = state.ocean
      const oceanDriftWm2 = startOcean && endOcean ? endOcean.reduce((max, ocean, i) => Math.max(max,
        (1 - landFraction[i]) * Math.abs(rotationOceanEnthalpy(ocean) - rotationOceanEnthalpy(startOcean[i])) / periodS), 0) : 0
      lastDrift = `temperature ${temperatureChangeK} K, water ${waterChangeKgM2} kg/m², ocean ${oceanDriftWm2} W/m²`
      options?.onCycle?.({ cycle, predictingCloud, temperatureChangeK, waterChangeKgM2, oceanDriftWm2,
        iceCover: endOcean?.reduce((mean, item, i) =>
          mean + oceanArea[i] * Math.min(1, item.thicknessM / seaIceSpreadThicknessM), 0) ?? 0 })
      const periodicClosed = !coarse && temperatureChangeK < (predictingCloud ? .3 : .08)
        && waterChangeKgM2 < (predictingCloud ? .12 : .03) && oceanDriftWm2 < 1.5
      if (periodicClosed || (initial.ocean && diagnosticIceCycles && cycle === cycleLimit)) {
        return { results, state, cycle, temperatureChangeK, waterChangeKgM2, oceanDriftWm2, periodicClosed }
      }
      // Once the coarse cycle is close, recompute from the same moving-star
      // boundary with the full per-phase tolerance before certifying a cycle.
      if (coarse && temperatureChangeK < 1.5 && waterChangeKgM2 < .2 && oceanDriftWm2 < 3) coarse = false

      const coordinate = (ocean: RotationSeaIceState) => rotationOceanEnthalpy(ocean) / rotationMixedLayerHeatCapacityJm2K
      // The secant step should respond to heat drift, rather than numerical
      // noise in nearly equal enthalpies. Only stabilize the shooting restart.
      const terminal = endOcean ? Float64Array.from(endOcean, value => roundSpinup(coordinate(value))) : state.surfaceK
      const residual = terminal.map((value, i) => value - (startOcean ? roundSpinup(coordinate(startOcean[i])) : start.surfaceK[i]))
      const accelerated = endOcean ? accelerateIceEnthalpy(terminal, residual, history[0])
        : accelerateOcean(terminal, residual, oceanArea, history)
      if (endOcean) {
        const ocean = endOcean.map((value, i) => landFraction[i] < 1
          ? rotationIceFromEnthalpy(roundSpinup(accelerated[i]) * rotationMixedLayerHeatCapacityJm2K, roundSpinup(value.skinK)) : value)
        state = { ...state, ocean, surfaceK: state.surfaceK.map((value, i) => landFraction[i] < 1 ? ocean[i].skinK : roundSpinup(value)),
          airK: state.airK.map(roundSpinup), columnWaterKgM2: state.columnWaterKgM2.map(roundSpinup) }
      } else {
        state = { ...state, surfaceK: accelerated }
      }
      history.unshift({ terminal, residual })
      if (history.length > 2) history.pop()
      previousPhases = results
    }
    throw new Error(`Moving-day climate did not close its solar cycle (${lastDrift})`)
  }

  const clear = solveCycle(core.initial())
  const cloudRainfallDayS = options?.solarDayCloudAccumulation ? periodS : dayS
  const clouds = clear.results.map((phase, i) => core.cloudFor(light[i], phase.bands, cloudRainfallDayS))
  options?.onCloudPrediction?.(clouds)
  const seaIce = prescribedIce ?? (reflectSeaIce ? clear.results.map((phase, i) => {
    const previous = clear.results[(i + phases - 1) % phases].state.surfaceK
    return phase.state.surfaceK.map((value, point) => {
      // Diagnose optically effective ice from freezing-point depression in
      // the clear-sky phase predictor. Keep it fixed during the heat solve.
      const oceanK = (value + previous[point]) / 2
      const freeze = Math.max(0, Math.min(1, (271.35 - oceanK) / 10))
      const ice = freeze * freeze * (3 - 2 * freeze)
      const iceAlbedo = Math.min(.75, .45 + .025 * (273 - oceanK))
      return (1 - landFraction[point]) * ice * (iceAlbedo - .1)
    })
  }) : undefined)
  const finalInitial = options?.thermodynamicSeaIce ? (() => {
    const ocean = Array.from(clear.state.surfaceK, skin => options.coldOceanStart ? rotationIceFromEnthalpy(0)
      : rotationIceFromEnthalpy(rotationMixedLayerHeatCapacityJm2K * (skin - seawaterFreezingTemperatureK), skin))
    return { ...clear.state, ocean,
      surfaceK: clear.state.surfaceK.map((skin, i) => landFraction[i] < 1 ? ocean[i].skinK : skin) }
  })() : clear.state
  const cloudy = solveCycle(finalInitial, clouds, seaIce)
  return {
    area: core.area, solarDayDays: periodS / dayS, cloudRainfallDayS, landHeatCapacityJm2K,
    phases: cloudy.results.map((phase, i) => ({
      ...summarizePhase(phase), zenith: light[i].zenithCosine, insolationWm2: light[i].incomingShortwaveWPerM2,
      seaIceFraction: phase.next.ocean && Float64Array.from(phase.next.ocean,
        (ocean, point) => (1 - landFraction[point]) * Math.min(1, ocean.thicknessM / seaIceSpreadThicknessM)),
      seaIceThicknessM: phase.next.ocean && Float64Array.from(phase.next.ocean,
        (ocean, point) => landFraction[point] < 1 ? ocean.thicknessM : 0),
    })),
    clearCycles: clear.cycle, cloudyCycles: cloudy.cycle,
    temperatureChangeK: cloudy.temperatureChangeK, waterChangeKgM2: cloudy.waterChangeKgM2,
    oceanDriftWm2: cloudy.oceanDriftWm2,
    periodicClosed: cloudy.periodicClosed,
    maxHeatResidualWm2: Math.max(...cloudy.results.map(phase => Math.abs(phase.heatResidualWm2))),
    maxWaterResidualWm2: Math.max(...cloudy.results.map(phase => Math.abs(phase.bands.waterBudget.residualWm2))),
    maxOceanResidualWm2: Math.max(...cloudy.results.map(phase => phase.maxOceanResidualWm2)),
  }
}

/** Extrapolate cells that have kept advancing in the same direction across two cycles. */
function accelerateIceEnthalpy(terminal: Float64Array, residual: Float64Array,
  previous?: { terminal: Float64Array; residual: Float64Array }) {
  if (!previous) return terminal
  return terminal.map((value, i) => {
    const change = residual[i]
    const previousChange = previous.residual[i]
    if (change * previousChange <= 0 || Math.abs(change) >= Math.abs(previousChange)
      || Math.abs(previousChange - change) < 1e-5) return value
    const factor = -change / (previousChange - change)
    const correction = factor * (previous.terminal[i] - value)
    // At melt onset a local secant can forecast across the wrong branch.
    // Carry the ordinary update across that transition.
    if (correction * change <= 0) return value
    const extrapolated = value + Math.max(-3, Math.min(3, correction))
    return extrapolated * value < 0 ? value : extrapolated
  })
}

function roundSpinup(value: number) {
  return Math.round(value * 1e6) / 1e6
}

function summarizePhase(result: ReturnType<ReturnType<typeof createRotationClimateCore>['solve']>) {
  return {
    surfaceC: result.state.surfaceC,
    absorbedWm2: result.bands.solar, outgoingWm2: result.state.outgoingWm2!,
    ...result.bands.waterBudget, evaporationWm2: result.next.evaporationWm2,
    ...(result.landEvaporationWm2 && { landEvaporationWm2: result.landEvaporationWm2,
      landRunoffWm2: result.landRunoffWm2, maxLandWaterResidualWm2: result.maxLandWaterResidualWm2 }),
    heatResidualWm2: result.heatResidualWm2, maxCellHeatResidualWm2: result.state.maxCellResidualWm2,
  }
}

/** Mix the last two periodic shooting residuals to accelerate the slow ocean mode. */
function accelerateOcean(
  terminal: Float64Array, residual: Float64Array, oceanArea: Float64Array,
  history: { terminal: Float64Array; residual: Float64Array }[],
) {
  const [last, older] = history
  if (!last) return terminal
  let a = 0
  let b = 0
  let cross = 0
  let x = 0
  let y = 0
  for (let i = 0; i < terminal.length; i++) {
    const first = last.residual[i] - residual[i]
    const second = older ? older.residual[i] - residual[i] : 0
    const weight = oceanArea[i]
    a += weight * first * first
    b += weight * second * second
    cross += weight * first * second
    x += weight * residual[i] * first
    y += weight * residual[i] * second
  }
  const determinant = a * b - cross * cross
  const independent = determinant > 1e-7 * a * b
  const first = independent ? (cross * y - b * x) / determinant : a > 0 ? -x / a : 0
  const second = independent ? (cross * x - a * y) / determinant : 0
  const safeFirst = Math.max(-24, Math.min(24, first))
  const safeSecond = Math.max(-24, Math.min(24, second))
  return terminal.map((value, i) => {
    if (oceanArea[i] === 0) return value
    const correction = safeFirst * (last.terminal[i] - value) +
      safeSecond * ((older?.terminal[i] ?? value) - value)
    return value + Math.max(-12, Math.min(12, correction))
  })
}
