import { detectSoftwareWebGpu, detectWebGpu } from '../compute/webGpuDevice'
import { createAquaplanetDailyProfiles } from './aquaplanetClimate'
import { decodeAquaplanetCheckpoint, encodeAquaplanetCheckpoint, type AquaplanetCheckpoint } from './aquaplanetCheckpoint'
import type { LiquidCloudAlbedoFit } from './cloudShortwave'
import { createCoupledSpectralVapor } from './coupledSpectralVapor'
import { createT21DryCore, type DryCoreState } from './dryCore'
import { createT21DryWebGpuStepper } from './dryWebGpu'
import { HELD_SUAREZ_CONFIG, HELD_SUAREZ_DECAY_S, heldSuarezInitialState } from './heldSuarez'
import { ALL_MOIST_PROCESSES, createT21MoistAquaplanet } from './moistAquaplanet'
import { checkRadiationStep, createRadiationProbeModel, type AquaplanetStartup, type RadiationProbeCase } from './radiativeAquaplanetProbe'
import { seaIceAtmosphereCovered, seaIceCovered } from './seaIce'
import { createT21SpectralTransform, t21ModeIndex } from './spectralTransform'
import { exerciseScalarSpectralTransform, exerciseVectorSpectralTransform } from './spectralWebGpuProbe'

const checkpoints = [1, 4, 16]
const maximumAbsoluteError = { surfacePressurePa: 0.002, temperatureK: 0.00005, windMPerS: 0.00005 }
const coupledLimits = { surfacePressurePa: 0.005, temperatureK: 0.0001, windMPerS: 0.0001 }
const moistLimits = { ...coupledLimits, mixingRatioKgPerKg: 0.0000001 }
const moistBudgetLimits = { relativeResidual: 1e-12, layerMassKgPerM2: 1e-9 }
const maximumRelativeMassError = 5e-15

/** Seed the dry probe and set nonzero pressure mean coefficients for the preservation check. */
function initialState(core: ReturnType<typeof createT21DryCore>) {
  const state = heldSuarezInitialState(core)
  state.surfacePressureAnomalyPa.real[0] = 0.1234567890123
  state.surfacePressureAnomalyPa.real[t21ModeIndex(2, 0)] = 120
  state.surfacePressureAnomalyPa.imaginary[t21ModeIndex(21, 21)] = 10
  for (const [level, layer] of state.layers.entries()) {
    layer.divergence.real[t21ModeIndex(3, 1)] = (level - 4) * 1e-7
    layer.divergence.imaginary[t21ModeIndex(21, 20)] = (level + 1) * 1e-8
    layer.vorticity.imaginary[t21ModeIndex(5, 2)] = (level + 1) * 1e-7
  }
  return state
}

/** Compare every stored spectral component for exact equality. */
function sameState(left: DryCoreState, right: DryCoreState) {
  /** Flatten the fields in dry-state order for exact coefficient comparison. */
  const fields = (state: DryCoreState) => [state.surfacePressureAnomalyPa,
    ...state.layers.flatMap(layer => [layer.vorticity, layer.divergence, layer.temperatureAnomalyK])]
  const expected = fields(right)
  return fields(left).every((field, index) => (['real', 'imaginary'] as const).every(component =>
    field[component].every((value, mode) => Object.is(value, expected[index][component][mode])),
  ))
}

/** Build an error checker for paired grid fields with a caller-supplied tolerance. */
function fieldComparator(core: ReturnType<typeof createT21DryCore>) {
  return (left: readonly Float64Array[], right: readonly Float64Array[], limit: number, fieldName = 'grid') => {
    let maxAbsolute = 0
    let meanSquare = 0
    for (const [index, field] of left.entries()) {
      const squared = field.map((value, point) => {
        const error = Math.abs(value - right[index][point])
        maxAbsolute = Math.max(maxAbsolute, error)
        return error ** 2
      })
      meanSquare += core.transform.areaMean(squared) / left.length
    }
    if (!(maxAbsolute <= limit)) throw new Error(`${fieldName} error ${maxAbsolute} exceeds ${limit}`)
    return { maxAbsolute, areaWeightedRms: Math.sqrt(meanSquare) }
  }
}

/** Compare fixed CPU and GPU checkpoints through the same grid and energy diagnostics. */
function compare(core: ReturnType<typeof createT21DryCore>, cpu: DryCoreState, gpu: DryCoreState,
  limits: typeof maximumAbsoluteError) {
  const reference = core.readGrid(cpu)
  const result = core.readGrid(gpu)
  const compareFields = fieldComparator(core)
  const errors = {
    surfacePressurePa: compareFields([reference.surfacePressurePa], [result.surfacePressurePa], Infinity, 'surfacePressurePa'),
    temperatureK: compareFields(reference.layers.map(layer => layer.temperatureK),
      result.layers.map(layer => layer.temperatureK), Infinity, 'temperatureK'),
    windMPerS: compareFields(reference.layers.flatMap(({ windMPerS }) => [windMPerS.east, windMPerS.north]),
      result.layers.flatMap(({ windMPerS }) => [windMPerS.east, windMPerS.north]), Infinity, 'windMPerS'),
  }
  const fields = Object.keys(errors) as (keyof typeof errors)[]
  if (fields.some(field => !(errors[field].maxAbsolute <= limits[field]))) {
    throw new Error(`Grid comparison exceeded a limit: ${JSON.stringify({ errors, limits })}`)
  }
  return errors
}

/** Verify dry dynamics and readback counts for the selected time step and terrain case. */
async function exerciseStep(device: GPUDevice, stepS: number, coupled = false, syntheticTerrain = false) {
  const terrainGrid = syntheticTerrain && createT21SpectralTransform(HELD_SUAREZ_CONFIG.radiusM).grid
  const surfaceGeopotentialM2PerS2 = terrainGrid ? Float64Array.from(terrainGrid.latitudesRad.flatMap(latitude =>
    terrainGrid.longitudesRad.map(longitude => HELD_SUAREZ_CONFIG.gravityMPerS2 * 400 * (1 + Math.cos(latitude) * Math.cos(longitude))))) : undefined
  const core = createT21DryCore(HELD_SUAREZ_CONFIG, { heldSuarez: true, diffusionEfoldingS: HELD_SUAREZ_DECAY_S, surfaceGeopotentialM2PerS2 })
  const initial = initialState(core)
  const meanPressure = initial.surfacePressureAnomalyPa.real[0]
  const initialMassKg = core.budgets(initial).massKg
  const stepper = await createT21DryWebGpuStepper(core, device, stepS, { spectralOnGpu: coupled })
  let serialStepper: typeof stepper | undefined
  try {
    if (coupled) serialStepper = await createT21DryWebGpuStepper(core, device, stepS, { spectralOnGpu: true, serialSpectral: true })
    const samples = []
    let cpu = initial
    let gpu = initial
    let replay = initial
    let serial = initial
    for (let step = 1; step <= Math.max(...checkpoints); step++) {
      cpu = core.stepSemiImplicit(cpu, stepS)
      gpu = await stepper.step(gpu)
      replay = await stepper.step(replay)
      if (!sameState(gpu, replay)) throw new Error(`WebGPU replay diverged at step ${step}`)
      if (serialStepper) {
        serial = await serialStepper.step(serial)
        if (!sameState(gpu, serial)) throw new Error(`Batched and serial WebGPU states differ at ${stepS} s, step ${step}`)
      }
      if (gpu.surfacePressureAnomalyPa.real[0] !== meanPressure) throw new Error(`Mean pressure drift at step ${step}`)
      if (!checkpoints.includes(step)) continue
      const comparison = compare(core, cpu, gpu, coupled ? coupledLimits : maximumAbsoluteError)
      const massKg = core.budgets(gpu).massKg
      const referenceMassKg = core.budgets(cpu).massKg
      const relativeError = Math.abs(massKg - referenceMassKg) / referenceMassKg
      const relativeDrift = Math.abs(massKg - initialMassKg) / initialMassKg
      if (!(Math.max(relativeError, relativeDrift) <= maximumRelativeMassError)) {
        throw new Error(`Dry mass drift at ${stepS} s, step ${step}: CPU difference ${relativeError}, drift ${relativeDrift}`)
      }
      samples.push({ step, ...comparison, dryMass: { massKg, referenceMassKg, relativeError, relativeDrift } })
    }
    const readbacks = stepper.readbackCount / (2 * Math.max(...checkpoints))
    const serialReadbacks = serialStepper && serialStepper.readbackCount / Math.max(...checkpoints)
    if (readbacks !== (coupled ? 16 : 2) || (coupled && serialReadbacks !== 280)) {
      throw new Error(`Unexpected WebGPU readbacks per step: ${readbacks}, serial ${serialReadbacks}`)
    }
    const batching = serialStepper ? { sameAdapterExact: true, readbacksPerStep: readbacks, serialReadbacksPerStep: serialReadbacks } : undefined
    return { stepS, initialMassKg, samples, repeatExact: true, meanPressureModeUnchanged: true, batching }
  } finally {
    serialStepper?.destroy()
    stepper.destroy()
  }
}

/** Compare coupled dry and moist transport against the CPU moisture step. */
async function exerciseMoistStep(device: GPUDevice, stepS: number) {
  const model = createT21MoistAquaplanet({
    ...ALL_MOIST_PROCESSES, surfaceSensibleHeat: true, boundaryLayerMixing: true, moistTemperatureRelaxation: true,
  })
  const { core } = model
  const initial = model.initialState()
  const bottomOffset = (initial.dry.layers.length - 1) * core.transform.grid.points
  const lowerHumidity = initial.moisture.mixingRatioKgPerKg.subarray(bottomOffset)
  for (let point = 0; point < lowerHumidity.length; point++) lowerHumidity[point] *= 1.25
  const meanPressure = initial.dry.surfacePressureAnomalyPa.real[0]
  const initialWater = model.waterBudget(initial).waterKgPerM2
  const stepper = await createT21DryWebGpuStepper(core, device, stepS, { spectralOnGpu: true })
  let massTransportActive = false
  const dynamics = {
    stepS, step: stepper.step,
    /** Advance the accelerated dry core and record whether any vertical transfer was used. */
    async stepWithMassTransfers(state: DryCoreState) {
      const result = await stepper.stepWithMassTransfers(state)
      massTransportActive ||= result.transfers.downKg.some(value => value !== 0)
        && result.transfers.eastKg.some(value => value !== 0)
      return result
    },
  }
  try {
    let cpu = initial
    let gpu = initial
    let netSeaInputKgPerM2 = 0
    let absoluteSeaInputKgPerM2 = 0
    let rainfallKgPerM2 = 0
    let maximumLayerMassErrorKgPerM2 = 0
    let maximumRelativeWaterResidual = 0
    let maximumRelativeEnergyResidual = 0
    let minimumMixingRatioKgPerKg = Infinity
    let mixingActive = false
    let sensibleHeatActive = false
    const samples = []
    const compareFields = fieldComparator(core)
    for (let step = 1; step <= Math.max(...checkpoints); step++) {
      cpu = model.step(cpu, stepS).state
      const { state, budget } = await model.stepWithDynamics(gpu, dynamics)
      const energyBefore = core.budgets(gpu.dry).dryEnergyJPerM2
      gpu = state
      const water = model.waterBudget(gpu)
      minimumMixingRatioKgPerKg = Math.min(minimumMixingRatioKgPerKg, water.minimumMixingRatioKgPerKg)
      netSeaInputKgPerM2 += budget.netSeaInputKgPerM2
      absoluteSeaInputKgPerM2 += Math.abs(budget.netSeaInputKgPerM2)
      rainfallKgPerM2 += budget.rainfallKgPerM2
      const waterResidual = Math.abs(water.waterKgPerM2 - initialWater - netSeaInputKgPerM2 + rainfallKgPerM2)
        / (initialWater + absoluteSeaInputKgPerM2 + rainfallKgPerM2)
      const sensible = budget.surfaceSensibleHeat
      const mixing = budget.boundaryLayerMixing
      if (!sensible || !mixing) throw new Error('Expected sensible heat and boundary-layer mixing budgets')
      sensibleHeatActive ||= sensible.absoluteHeatJPerM2 > 0
      mixingActive ||= mixing.absoluteLayerHeatChangeJPerM2 > 0 && mixing.absoluteLayerWaterChangeKgPerM2 > 0
      const heatBefore = [budget.releasedHeatJPerM2, sensible.netHeatJPerM2, mixing.netHeatJPerM2]
      const projections = [budget, sensible, mixing]
      const heatScale = [budget.releasedHeatJPerM2, sensible.absoluteHeatJPerM2, mixing.absoluteLayerHeatChangeJPerM2]
      const energyResidual = Math.abs(core.budgets(gpu.dry).dryEnergyJPerM2 - budget.dryStageEnergyJPerM2
        - projections.reduce((sum, heat) => sum + heat.appliedHeatJPerM2, 0)) / energyBefore
      const validHeating = projections.every((heat, index) =>
        Math.abs(heat.projectedHeatJPerM2 - heatBefore[index]) <= moistBudgetLimits.relativeResidual * heatScale[index]
        && Math.abs(heat.appliedHeatJPerM2 - heat.projectedHeatJPerM2) <= heat.storageRoundoffBoundJPerM2)
      const validMixing = mixing.absoluteColumnHeatResidualJPerM2 <= mixing.columnHeatRoundoffAllowanceJPerM2
        + moistBudgetLimits.relativeResidual * mixing.absoluteLayerHeatChangeJPerM2
        && mixing.absoluteColumnWaterResidualKgPerM2 <= mixing.columnWaterRoundoffAllowanceKgPerM2
        + moistBudgetLimits.relativeResidual * mixing.absoluteLayerWaterChangeKgPerM2
      maximumLayerMassErrorKgPerM2 = Math.max(maximumLayerMassErrorKgPerM2, budget.maximumDryMassErrorKgPerM2)
      maximumRelativeWaterResidual = Math.max(maximumRelativeWaterResidual, waterResidual)
      maximumRelativeEnergyResidual = Math.max(maximumRelativeEnergyResidual, energyResidual)
      if (!(maximumLayerMassErrorKgPerM2 <= moistBudgetLimits.layerMassKgPerM2
        && Math.max(maximumRelativeWaterResidual, maximumRelativeEnergyResidual) <= moistBudgetLimits.relativeResidual
        && validHeating && validMixing && gpu.dry.surfacePressureAnomalyPa.real[0] === meanPressure)) {
        throw new Error(`Moist budget failed at ${stepS} s, step ${step}: mass=${maximumLayerMassErrorKgPerM2}, `
          + `water=${waterResidual}, energy=${energyResidual}, heating=${validHeating}, mixing=${validMixing}`)
      }
      if (!checkpoints.includes(step)) continue
      /** Split a flattened grid field into views over the probe's dry sigma layers. */
      const layers = (values: Float64Array) => gpu.dry.layers.map((_, level) =>
        values.subarray(level * core.transform.grid.points, (level + 1) * core.transform.grid.points))
      samples.push({ step, ...compare(core, cpu.dry, gpu.dry, moistLimits),
        mixingRatioKgPerKg: compareFields(layers(cpu.moisture.mixingRatioKgPerKg),
          layers(gpu.moisture.mixingRatioKgPerKg), moistLimits.mixingRatioKgPerKg) })
    }
    if (!(massTransportActive && rainfallKgPerM2 > 0 && absoluteSeaInputKgPerM2 > 0 && mixingActive && sensibleHeatActive)) {
      throw new Error(`Inactive moist process at ${stepS} s: transport=${massTransportActive}, rain=${rainfallKgPerM2}, `
        + `sea-air exchange=${absoluteSeaInputKgPerM2}, mixing=${mixingActive}, sensible heat=${sensibleHeatActive}`)
    }
    return { stepS, samples, massTransportActive, mixingActive, sensibleHeatActive, netSeaInputKgPerM2, rainfallKgPerM2,
      minimumMixingRatioKgPerKg, maximumLayerMassErrorKgPerM2, maximumRelativeWaterResidual, maximumRelativeEnergyResidual }
  } finally {
    stepper.destroy()
  }
}

/** Compare the selected radiation and surface case against the CPU reference. */
async function exerciseRadiativeStep(device: GPUDevice, stepS: number, probeCase: RadiationProbeCase,
  { cpuSpectral, gpuSpectralGroup, precipitationEvaporation, verticalMomentumMixing, shallowConvection, dryConvectiveAdjustment,
    radiationPreWetThermodynamics, cloudOpticsFit, sharedBoundary, sharedBoundarySha256, seasonalInput }: ProbeSettings) {
  const model = createRadiationProbeModel(probeCase, false, probeCase === 'cold-sea-ice', precipitationEvaporation, 'warm-screen',
    { verticalMomentumMixing, shallowConvection, dryConvectiveAdjustment, radiationPreWetThermodynamics,
      cloudOpticsFit, sharedBoundary, sharedBoundarySha256, seasonalInput })
  const { core } = model
  const surfaceStressLimitPa = 1e-5
  const stepper = await createT21DryWebGpuStepper(core, device, stepS, { spectralOnGpu: !cpuSpectral, gpuSpectralGroup })
  try {
    const samples = []
    const compareFields = fieldComparator(core)
    let cpu = model.initialState()
    if (probeCase === 'cold-sea-ice' && cpu.seaIce) {
      const donor = cpu.seaIce.thicknessM.findIndex(depth => depth > 0)
      if (donor < 0) throw new Error('Cold sea ice probe requires an initial ice donor cell')
      cpu.seaIce.thicknessM[donor] = 9.02
      cpu.seaIce.concentration[donor + 1] = 0.4
    }
    let gpu = cpu
    let cumulativeConvectiveRainKgPerM2 = 0
    let cumulativePrecipitationEvaporationKgPerM2 = 0
    let formedIce = false
    let sublimatedIce = false
    let depositedIce = false
    let cumulativeSnowfallKgPerM2 = 0
    let retainedSnow = false
    let cappedIce = false
    let appliedBasalCooling = false
    let uncoveredThickIce = false
    let firstStepCloudEffectWPerM2: { outgoingLongwave: number; absorbedSolar: number; netSurfaceRadiation: number } | undefined
    for (let step = 1; step <= Math.max(...checkpoints); step++) {
      const reference = model.step(cpu, stepS)
      const next = await model.stepWithDynamics(gpu, stepper)
      const cpuLedger = checkRadiationStep(model, cpu, reference, stepS)
      const gpuLedger = checkRadiationStep(model, gpu, next, stepS)
      const previousIce = gpu.seaIce
      if (previousIce && next.state.seaIce?.thicknessM.some((value, point) => value > 0 && previousIce.thicknessM[point] === 0)) {
        formedIce = true
      }
      const iceVapor = next.fields.iceVaporToAtmosphereKgPerM2
      uncoveredThickIce ||= previousIce?.thicknessM.some((depth, point) => seaIceCovered(depth)
        && !seaIceAtmosphereCovered(previousIce.concentration[point]) && iceVapor?.[point] === 0) ?? false
      sublimatedIce ||= iceVapor?.some(value => value > 0) ?? false
      depositedIce ||= iceVapor?.some(value => value < 0) ?? false
      cumulativeSnowfallKgPerM2 += gpuLedger.snowfallKgPerM2 ?? 0
      retainedSnow ||= next.state.seaIce?.snowWaterKgPerM2.some(value => value > 0) ?? false
      cappedIce ||= (gpuLedger.ocean?.capMeltJPerM2 ?? 0) > 0
      appliedBasalCooling ||= (gpuLedger.ocean?.appliedBasalCoolingJPerM2 ?? 0) > 0
      cumulativeConvectiveRainKgPerM2 += gpuLedger.convectiveRainfallKgPerM2 ?? 0
      cumulativePrecipitationEvaporationKgPerM2 += gpuLedger.evaporatedPrecipitationKgPerM2 ?? 0
      if (step === 1 && (probeCase === 'cloud-longwave' || probeCase === 'cloud-radiation' || probeCase === 'stratiform-cloud')) {
        const clear = createRadiationProbeModel('slab-ocean').step(cpu, stepS).budget.radiation
        firstStepCloudEffectWPerM2 = { outgoingLongwave: gpuLedger.outgoingLongwaveWPerM2 - clear.outgoingLongwaveWPerM2,
          absorbedSolar: gpuLedger.absorbedSolarWPerM2 - clear.absorbedSolarWPerM2,
          netSurfaceRadiation: (gpuLedger.surfaceRadiativeHeatJPerM2 - clear.surfaceRadiativeHeatJPerM2) / stepS }
        const shortwaveExpected = probeCase === 'cloud-longwave'
          ? Math.abs(firstStepCloudEffectWPerM2.absorbedSolar) < 1e-4 : firstStepCloudEffectWPerM2.absorbedSolar < 0
        const coverExpected = probeCase !== 'stratiform-cloud' || (gpuLedger.meanCloudCover ?? 0) > 0
        if (!(firstStepCloudEffectWPerM2.outgoingLongwave < 0 && shortwaveExpected && coverExpected)) {
          throw new Error(`Clouds did not affect the expected radiation bands: ${JSON.stringify(firstStepCloudEffectWPerM2)}`)
        }
      }
      cpu = reference.state
      gpu = next.state
      if (!checkpoints.includes(step)) continue
      /** Split a flattened aquaplanet atmosphere field into sigma-layer views. */
      const layers = (values: Float64Array) => gpu.atmosphere.dry.layers.map((_, layer) =>
        values.subarray(layer * core.transform.grid.points, (layer + 1) * core.transform.grid.points))
      const cpuStress = cpu.atmosphere.previousSurfaceStressPa
      const gpuStress = gpu.atmosphere.previousSurfaceStressPa
      if (!cpuStress || !gpuStress) throw new Error('Radiative aquaplanet did not retain previous surface wind stress')
      let errors
      try {
        errors = compare(core, cpu.atmosphere.dry, gpu.atmosphere.dry, moistLimits)
      } catch (error) {
        throw new Error(`${probeCase}, step ${step} at ${stepS} s: ${String(error)}; `
          + `CPU/GPU rain = ${cpuLedger.convectiveRainfallKgPerM2}/${gpuLedger.convectiveRainfallKgPerM2} kg/m²`)
      }
      samples.push({ step, ...errors,
        mixingRatioKgPerKg: compareFields(layers(cpu.atmosphere.moisture.mixingRatioKgPerKg),
          layers(gpu.atmosphere.moisture.mixingRatioKgPerKg), moistLimits.mixingRatioKgPerKg),
        surfaceStressPa: compareFields([cpuStress], [gpuStress], surfaceStressLimitPa),
        ...(cpu.slabTemperatureK && gpu.slabTemperatureK ? {
          slabTemperatureK: compareFields([cpu.slabTemperatureK], [gpu.slabTemperatureK], moistLimits.temperatureK),
        } : {}), ...(cpu.seaIce && gpu.seaIce ? {
          seaIceThicknessM: compareFields([cpu.seaIce.thicknessM], [gpu.seaIce.thicknessM], 1e-5),
          seaIceConcentration: compareFields([cpu.seaIce.concentration], [gpu.seaIce.concentration], 1e-5),
          seaIceCover: compareFields([cpu.seaIce.concentration.map(value => Number(seaIceAtmosphereCovered(value)))],
            [gpu.seaIce.concentration.map(value => Number(seaIceAtmosphereCovered(value)))], 0, 'sea ice mask'),
          seaIceSkinTemperatureK: compareFields([cpu.seaIce.skinTemperatureK], [gpu.seaIce.skinTemperatureK], moistLimits.temperatureK),
          snowWaterKgPerM2: compareFields([cpu.seaIce.snowWaterKgPerM2], [gpu.seaIce.snowWaterKgPerM2], 1e-4),
          pendingBasalCoolingJPerM2: compareFields([cpu.seaIce.pendingBasalCoolingJPerM2], [gpu.seaIce.pendingBasalCoolingJPerM2], 1),
        } : {}), ...(cpu.land && gpu.land ? {
          landTemperatureK: compareFields(cpu.land.temperatureK, gpu.land.temperatureK, moistLimits.temperatureK),
          landSoilWaterKgPerM2: compareFields([cpu.land.soilWaterKgPerM2], [gpu.land.soilWaterKgPerM2], 1e-3),
          landSnowKgPerM2: compareFields([cpu.land.snowWaterKgPerM2], [gpu.land.snowWaterKgPerM2], 1e-3),
        } : {}), cpuLedger, gpuLedger })
    }
    if (probeCase === 'cumulus-convection' && !(cumulativeConvectiveRainKgPerM2 > 0)) throw new Error('No convective rain in the coupled probe')
    if (precipitationEvaporation && seasonalInput === undefined && !(cumulativePrecipitationEvaporationKgPerM2 > 0)) {
      throw new Error('No rain or snow evaporated in the coupled probe')
    }
    if (probeCase === 'cold-sea-ice' && !(formedIce && sublimatedIce && depositedIce && retainedSnow && cumulativeSnowfallKgPerM2 > 0
      && cappedIce && appliedBasalCooling && uncoveredThickIce)) {
      throw new Error('Cold sea ice probe did not exercise freezing, partial coverage, ice vapor exchange, snowfall, and delayed cap cooling')
    }
    return { stepS, surfaceStressLimitPa, samples, ...(firstStepCloudEffectWPerM2 ? { firstStepCloudEffectWPerM2 } : {}),
      ...(precipitationEvaporation ? { cumulativePrecipitationEvaporationKgPerM2 } : {}),
      ...(probeCase === 'cold-sea-ice' ? { formedIce, sublimatedIce, depositedIce, cumulativeSnowfallKgPerM2, retainedSnow,
        cappedIce, appliedBasalCooling, uncoveredThickIce } : {}),
      ...(probeCase === 'cumulus-convection' ? { cumulativeConvectiveRainKgPerM2 } : {}) }
  } finally {
    stepper.destroy()
  }
}

interface AdapterInfo {
  vendor: string
  architecture: string
  device: string
  description: string
  isFallbackAdapter: boolean | undefined
}

interface ProbeSettings {
  hardware: boolean
  software: boolean
  cpuSpectral: boolean
  gpuSpectralGroup?: 'scalar' | 'vector'
  days?: number
  seaIce: boolean
  snow: boolean
  precipitationEvaporation: boolean
  reconstructVerticalVapor: boolean
  coupledSpectralVapor?: boolean
  verticalMomentumMixing: boolean
  shallowConvection?: boolean
  dryConvectiveAdjustment?: boolean
  flatCloudThreshold?: boolean
  radiationPreWetThermodynamics?: boolean
  stockRadiationOrder?: boolean
  cloudOpticsFit?: LiquidCloudAlbedoFit
  syntheticTerrain: boolean
  sharedBoundary?: unknown
  sharedBoundarySha256?: string
  seasonalInput?: unknown
  aquaplanetStartup: AquaplanetStartup
  stepS?: 450 | 900
  persistDays?: boolean
  checkpointText?: string
  checkpointAdapter?: AdapterInfo
  suite: 'gravity' | 'scalar' | 'vector' | 'coupled' | 'moist' | RadiationProbeCase
}

/** Send a daily sample and restart to the host and wait for its acknowledgement. */
async function persistAquaplanetDay(checkpoint: AquaplanetCheckpoint, sample: object, adapter: AdapterInfo) {
  const { port1, port2 } = new MessageChannel()
  try {
    await new Promise<void>(done => {
      /** Confirm that the host has received the daily sample and checkpoint. */
      port1.onmessage = () => done()
      self.postMessage({ checkpointText: encodeAquaplanetCheckpoint(checkpoint), day: checkpoint.day, sample, adapter }, { transfer: [port2] })
    })
  } finally {
    port1.close()
  }
}

/** Run the coupled aquaplanet for the requested days and emit validated daily checkpoints. */
async function exerciseAquaplanetDays(device: GPUDevice, stepS: number, days: number,
  { cpuSpectral, gpuSpectralGroup, seaIce, snow, precipitationEvaporation, reconstructVerticalVapor, coupledSpectralVapor, verticalMomentumMixing,
    shallowConvection, dryConvectiveAdjustment, flatCloudThreshold, radiationPreWetThermodynamics, stockRadiationOrder, cloudOpticsFit,
    aquaplanetStartup, checkpointText, persistDays,
    sharedBoundary, sharedBoundarySha256, seasonalInput }: ProbeSettings,
  adapter: AdapterInfo) {
  const model = createRadiationProbeModel(seasonalInput === undefined ? 'cumulus-convection' : 'mixed-surface',
    seaIce, snow, precipitationEvaporation, aquaplanetStartup,
    { reconstructVerticalVapor, verticalMomentumMixing, shallowConvection, dryConvectiveAdjustment, flatCloudThreshold, radiationPreWetThermodynamics,
      stockRadiationOrder, cloudOpticsFit, sharedBoundary, sharedBoundarySha256, seasonalInput })
  const { core, landMask, comparisonCalendar } = model
  const { areaMean, grid } = core.transform
  const checkpoint = checkpointText && decodeAquaplanetCheckpoint(checkpointText, stepS, grid.points, seaIce,
    landMask !== undefined, coupledSpectralVapor, stockRadiationOrder)
  const resume = checkpoint || undefined
  const stepsPerDay = 86_400 / stepS
  const oceanMask = landMask && Float64Array.from(landMask, value => 1 - value)
  const oceanAreaFraction = oceanMask && areaMean(oceanMask)
  const stepper = await createT21DryWebGpuStepper(core, device, stepS, { spectralOnGpu: !cpuSpectral, gpuSpectralGroup })
  try {
    let state = resume?.state ?? model.initialState()
    if (coupledSpectralVapor && (!stepper.spectralBatch || gpuSpectralGroup || reconstructVerticalVapor)) {
      throw new RangeError('Coupled spectral vapor comparison requires the complete WebGPU spectral path')
    }
    const vapor = coupledSpectralVapor && createCoupledSpectralVapor(core, model.dryConfig, { batch: stepper.spectralBatch },
      resume?.vaporHistory && { history: resume.vaporHistory, moisture: state.atmosphere.moisture, stepS }, model.stockSpectralStepS,
      stockRadiationOrder)
    const storedWaterKgPerM2 = model.waterBudget(state.atmosphere).waterKgPerM2
    const initialWaterKgPerM2 = resume?.initialWaterKgPerM2 ?? storedWaterKgPerM2
    let finalWaterKgPerM2 = resume?.finalWaterKgPerM2 ?? initialWaterKgPerM2
    if (storedWaterKgPerM2 !== finalWaterKgPerM2) throw new Error('Checkpoint water storage does not match the cumulative ledger')
    let cumulativeEvaporationKgPerM2 = resume?.cumulativeEvaporationKgPerM2 ?? 0
    let cumulativeAbsoluteSeaExchangeKgPerM2 = resume?.cumulativeAbsoluteSeaExchangeKgPerM2 ?? 0
    let cumulativeRainKgPerM2 = resume?.cumulativeRainKgPerM2 ?? 0
    const startDay = resume?.day ?? 0
    const samples = []
    for (let day = startDay + 1; day <= startDay + days; day++) {
      const readbacksBeforeDay = stepper.readbackCount
      const fromElapsedS = state.elapsedS
      const profiles = createAquaplanetDailyProfiles(grid, landMask)
      const startWaterKgPerM2 = finalWaterKgPerM2
      let evaporationKgPerM2 = 0
      let absoluteSeaExchangeKgPerM2 = 0
      let rainKgPerM2 = 0
      let convectiveRainKgPerM2 = 0
      let snowfallKgPerM2 = 0
      let evaporatedPrecipitationKgPerM2 = 0
      let absorbedSolarWPerM2 = 0
      let outgoingLongwaveWPerM2 = 0
      let meanCloudCover = 0
      let maximumRelativeEnergyResidual = 0
      let maximumCoupledHeatResidualWPerM2 = 0
      let maximumSpectralVaporResidualKgPerM2 = 0
      let maximumLandWaterResidualKgPerM2 = 0
      let maximumLandHeatRoundoffFraction = 0
      let verticalMixingHeatJPerM2 = 0
      let verticalProjectionHeatJPerM2 = 0
      let maximumVerticalWorkResidualJPerM2 = 0
      let maximumVerticalAngularMomentumChangePerRadiusKgPerMS = 0
      let shallowConvectionAreaFraction = 0
      let dryAdjustmentAreaFraction = 0
      let dryAdjustmentRedistributedHeatJPerM2 = 0
      let dryAdjustmentRedistributedWaterKgPerM2 = 0
      let maximumDryAdjustmentColumnRoundoffFraction = 0
      let shallowRedistributedHeatJPerM2 = 0
      let shallowRedistributedWaterKgPerM2 = 0
      let maximumShallowColumnRoundoffFraction = 0
      for (let step = 1; step <= stepsPerDay; step++) {
        try {
          const currentVapor = stockRadiationOrder && vapor ? vapor.readCurrentVaporForPhysics(state.atmosphere) : undefined
          const next = await model.stepWithDynamics(state, stepper, vapor ? vapor.advance : undefined, currentVapor)
          if (vapor) maximumSpectralVaporResidualKgPerM2 = Math.max(maximumSpectralVaporResidualKgPerM2,
            await vapor.finish(next.state.atmosphere.moisture))
          const nextGrid = core.readGrid(next.state.atmosphere.dry)
          const ledger = checkRadiationStep(model, state, next, stepS, nextGrid, finalWaterKgPerM2)
          const { netSeaInputKgPerM2, rainfallKgPerM2 } = next.budget
          if (!ledger.ocean || ledger.meanCloudCover === undefined) throw new Error('Missing coupled ocean or cloud diagnostics')
          profiles.add(next.fields, stepS, next.state, nextGrid)
          evaporationKgPerM2 += netSeaInputKgPerM2
          absoluteSeaExchangeKgPerM2 += Math.abs(netSeaInputKgPerM2)
          rainKgPerM2 += rainfallKgPerM2
          convectiveRainKgPerM2 += ledger.convectiveRainfallKgPerM2 ?? 0
          snowfallKgPerM2 += ledger.snowfallKgPerM2 ?? 0
          evaporatedPrecipitationKgPerM2 += ledger.evaporatedPrecipitationKgPerM2 ?? 0
          absorbedSolarWPerM2 += ledger.absorbedSolarWPerM2 / stepsPerDay
          outgoingLongwaveWPerM2 += ledger.outgoingLongwaveWPerM2 / stepsPerDay
          meanCloudCover += ledger.meanCloudCover / stepsPerDay
          maximumRelativeEnergyResidual = Math.max(maximumRelativeEnergyResidual, ledger.relativeEnergyResidual)
          maximumCoupledHeatResidualWPerM2 = Math.max(maximumCoupledHeatResidualWPerM2, ledger.ocean.coupledHeatResidualWPerM2)
          if (ledger.land) {
            maximumLandWaterResidualKgPerM2 = Math.max(maximumLandWaterResidualKgPerM2, ledger.land.maximumLandWaterResidualKgPerM2)
            maximumLandHeatRoundoffFraction = Math.max(maximumLandHeatRoundoffFraction, ledger.land.maximumLandHeatRoundoffFraction)
          }
          if (ledger.verticalMix) {
            const { workHeatJPerM2, kineticLossJPerM2, projectionHeatJPerM2 } = ledger.verticalMix
            verticalMixingHeatJPerM2 += workHeatJPerM2
            verticalProjectionHeatJPerM2 += projectionHeatJPerM2
            maximumVerticalWorkResidualJPerM2 = Math.max(maximumVerticalWorkResidualJPerM2, Math.abs(workHeatJPerM2 - kineticLossJPerM2))
            maximumVerticalAngularMomentumChangePerRadiusKgPerMS = Math.max(maximumVerticalAngularMomentumChangePerRadiusKgPerMS,
              ledger.verticalMix.angularMomentumChangePerRadiusKgPerMS)
          }
          if (ledger.shallowConvection) {
            const shallow = ledger.shallowConvection
            shallowConvectionAreaFraction += shallow.areaFraction / stepsPerDay
            shallowRedistributedHeatJPerM2 += shallow.absoluteLayerHeatChangeJPerM2
            shallowRedistributedWaterKgPerM2 += shallow.absoluteLayerWaterChangeKgPerM2
            maximumShallowColumnRoundoffFraction = Math.max(maximumShallowColumnRoundoffFraction,
              shallow.maximumColumnHeatRoundoffFraction, shallow.maximumColumnWaterRoundoffFraction)
          }
          if (ledger.dryConvectiveAdjustment) {
            const adjustment = ledger.dryConvectiveAdjustment
            dryAdjustmentAreaFraction += adjustment.areaFraction / stepsPerDay
            dryAdjustmentRedistributedHeatJPerM2 += adjustment.absoluteLayerHeatChangeJPerM2
            dryAdjustmentRedistributedWaterKgPerM2 += adjustment.absoluteLayerWaterChangeKgPerM2
            maximumDryAdjustmentColumnRoundoffFraction = Math.max(maximumDryAdjustmentColumnRoundoffFraction,
              adjustment.maximumColumnHeatRoundoffFraction, adjustment.maximumColumnWaterRoundoffFraction)
          }
          finalWaterKgPerM2 = ledger.finalWaterKgPerM2
          state = next.state
        } catch (error) {
          throw new Error(`Aquaplanet ${stepS} s, day ${day}, step ${step}: ${String(error)}`)
        }
      }
      cumulativeEvaporationKgPerM2 += evaporationKgPerM2
      cumulativeAbsoluteSeaExchangeKgPerM2 += absoluteSeaExchangeKgPerM2
      cumulativeRainKgPerM2 += rainKgPerM2
      const relativeWaterResidual = Math.abs(startWaterKgPerM2 + evaporationKgPerM2 - rainKgPerM2 - finalWaterKgPerM2)
        / (startWaterKgPerM2 + absoluteSeaExchangeKgPerM2 + rainKgPerM2)
      const cumulativeRelativeWaterResidual = Math.abs(initialWaterKgPerM2 + cumulativeEvaporationKgPerM2 - cumulativeRainKgPerM2 - finalWaterKgPerM2)
        / (initialWaterKgPerM2 + cumulativeAbsoluteSeaExchangeKgPerM2 + cumulativeRainKgPerM2)
      if (!(Math.max(relativeWaterResidual, cumulativeRelativeWaterResidual) <= moistBudgetLimits.relativeResidual)) {
        throw new Error(`Aquaplanet ${stepS} s, day ${day}: daily/cumulative water residual ${relativeWaterResidual}/${cumulativeRelativeWaterResidual}`)
      }
      const { surfacePressurePa, layers } = core.readGrid(state.atmosphere.dry)
      const lowestLayer = layers[layers.length - 1]
      if (!state.slabTemperatureK || !lowestLayer) throw new Error('Missing ocean or atmospheric state')
      const { slabTemperatureK } = state
      const meanSlabTemperatureK = oceanMask
        ? (oceanAreaFraction ? areaMean(slabTemperatureK.map((value, point) => oceanMask[point] * value)) / oceanAreaFraction : null)
        : areaMean(slabTemperatureK)
      const sample = { day, finalWaterKgPerM2, evaporationKgPerM2, rainKgPerM2, convectiveRainKgPerM2,
        ...(snow ? { snowfallKgPerM2 } : {}),
        ...(precipitationEvaporation ? { evaporatedPrecipitationKgPerM2 } : {}),
        absorbedSolarWPerM2, outgoingLongwaveWPerM2, meanCloudCover, relativeWaterResidual, cumulativeRelativeWaterResidual,
        maximumRelativeEnergyResidual, maximumCoupledHeatResidualWPerM2,
        ...(vapor ? { maximumSpectralVaporResidualKgPerM2, webGpuReadbacks: stepper.readbackCount - readbacksBeforeDay } : {}),
        ...(landMask ? { maximumLandWaterResidualKgPerM2, maximumLandHeatRoundoffFraction } : {}),
        ...(comparisonCalendar ? { window: { fromElapsedS, untilElapsedS: state.elapsedS,
          firstStockStep: comparisonCalendar.startStep + fromElapsedS / stepS,
          untilStockStep: comparisonCalendar.startStep + state.elapsedS / stepS } } : {}),
        ...(verticalMomentumMixing ? { verticalMixingHeatJPerM2, verticalProjectionHeatJPerM2,
          maximumVerticalWorkResidualJPerM2, maximumVerticalAngularMomentumChangePerRadiusKgPerMS } : {}),
        ...(shallowConvection ? { shallowConvectionAreaFraction, shallowRedistributedHeatJPerM2,
          shallowRedistributedWaterKgPerM2, maximumShallowColumnRoundoffFraction } : {}),
        ...(dryConvectiveAdjustment ? { dryAdjustmentAreaFraction, dryAdjustmentRedistributedHeatJPerM2,
          dryAdjustmentRedistributedWaterKgPerM2, maximumDryAdjustmentColumnRoundoffFraction } : {}),
        endOfDay: { minimumSurfacePressurePa: Math.min(...surfacePressurePa), maximumSurfacePressurePa: Math.max(...surfacePressurePa),
          minimumTemperatureK: Math.min(...layers.map(layer => Math.min(...layer.temperatureK))),
          maximumWindMPerS: Math.max(...layers.map(layer => Math.max(...layer.windMPerS.east.map((east, point) =>
            Math.hypot(east, layer.windMPerS.north[point]))))),
          meanLowestLayerTemperatureK: areaMean(lowestLayer.temperatureK), meanSlabTemperatureK },
      }
      if (!(sample.endOfDay.minimumSurfacePressurePa > 0 && sample.endOfDay.minimumTemperatureK > 0
        && Number.isFinite(sample.endOfDay.maximumWindMPerS))) throw new Error(`Invalid aquaplanet state on day ${day} at ${stepS} s`)
      const dailySample = { ...sample, ...profiles.finish() }
      if (persistDays) {
        const error = await device.popErrorScope()
        device.pushErrorScope('validation')
        if (error) throw new Error(`WebGPU validation on aquaplanet day ${day}: ${error.message}`)
        await persistAquaplanetDay({ stepS, day, state, initialWaterKgPerM2, finalWaterKgPerM2,
          ...(vapor ? { vaporHistory: vapor.readCompletedHistory(state.atmosphere.moisture) } : {}),
          cumulativeEvaporationKgPerM2, cumulativeAbsoluteSeaExchangeKgPerM2, cumulativeRainKgPerM2 }, dailySample, adapter)
      }
      samples.push(dailySample)
      console.info(`EPS aquaplanet ${stepS} s ${JSON.stringify(sample)}`)
    }
    const latitudesDeg = core.transform.grid.latitudesRad.map(latitude => latitude * 180 / Math.PI)
    return { stepS, latitudesDeg, initialWaterKgPerM2, cumulativeRainKgPerM2, samples,
      criticalRelativeHumidityByLayer: model.criticalRelativeHumidityByLayer }
  } finally {
    stepper.destroy()
  }
}

/** Dispatch the selected EPS probe with its configured model options. */
async function exerciseSuite(device: GPUDevice, settings: ProbeSettings, adapter: AdapterInfo) {
  const { suite, cpuSpectral, gpuSpectralGroup, days, seaIce, snow, precipitationEvaporation, aquaplanetStartup } = settings
  if (days !== undefined) return {
    scope: settings.seasonalInput === undefined
      ? `T21 wet aquaplanet with Kuo convection, diagnosed clouds and a slab ocean (${snow ? 'sea ice and snow' : seaIce ? 'bare sea ice' : 'no sea ice'}); this report does not score native agreement`
      : 'T21 mixed surface with a paired seasonal clock; daily land and ocean statistics, not a native agreement score',
    aquaplanetStartup,
    verticalVaporTransport: settings.coupledSpectralVapor ? 'coupled-spectral' : settings.reconstructVerticalVapor ? 'bounded-linear' : 'upwind',
    verticalMomentumMixing: settings.verticalMomentumMixing,
    ...(settings.shallowConvection ? { shallowConvection: true } : {}),
    ...(settings.dryConvectiveAdjustment ? { dryConvectiveAdjustment: true } : {}),
    ...(settings.radiationPreWetThermodynamics ? { radiationPreWetThermodynamics: true } : {}),
    ...(settings.stockRadiationOrder ? { stockRadiationOrder: true } : {}),
    ...(settings.cloudOpticsFit ? { cloudOpticsFit: settings.cloudOpticsFit } : {}),
    gpuSpectralTransforms: cpuSpectral ? 'none' : (gpuSpectralGroup ?? 'all'),
    precipitationEvaporation,
    budgetLimits: moistBudgetLimits,
    days,
    cases: settings.stepS ? [await exerciseAquaplanetDays(device, settings.stepS, days, settings, adapter)]
      : [await exerciseAquaplanetDays(device, 450, days, settings, adapter), await exerciseAquaplanetDays(device, 900, days, settings, adapter)],
  }
  if (suite === 'radiative' || suite === 'slab-ocean' || suite === 'cloud-longwave' || suite === 'cloud-radiation' || suite === 'stratiform-cloud' || suite === 'cumulus-convection' || suite === 'cold-sea-ice' || suite === 'mixed-surface') {
    const setup = suite === 'cold-sea-ice' ? 'clear sky, slab ocean, thermodynamic sea ice and snow'
      : suite === 'cumulus-convection' ? 'Kuo cumulus convection, diagnosed clouds and a liquid slab ocean'
      : suite === 'stratiform-cloud' ? 'diagnosed stratiform clouds and a liquid slab ocean'
      : suite === 'cloud-radiation' ? 'prescribed shortwave and longwave clouds and a liquid slab ocean'
      : suite === 'cloud-longwave' ? 'prescribed longwave cloud and a liquid slab ocean'
        : suite === 'mixed-surface' ? `${settings.sharedBoundary === undefined ? 'synthetic' : 'shared external'} terrain and land mask, land heat and water storage, and ${settings.seasonalInput === undefined ? 'a liquid slab ocean' : 'seasonal forcing, a slab ocean, sea ice and snow'}`
          : suite === 'slab-ocean' ? 'clear sky and a liquid slab ocean' : 'clear sky and fixed SST'
    return {
      scope: `Short T21 moist ${suite === 'mixed-surface' ? 'planet' : 'aquaplanet'} with ${setup}; mixed WebGPU and CPU FP64 compared to CPU FP64`,
      seasonalForcing: settings.seasonalInput !== undefined,
      ...(settings.verticalMomentumMixing ? { verticalMomentumMixing: true } : {}),
      ...(settings.shallowConvection ? { shallowConvection: true } : {}),
      ...(settings.dryConvectiveAdjustment ? { dryConvectiveAdjustment: true } : {}),
      ...(settings.radiationPreWetThermodynamics ? { radiationPreWetThermodynamics: true } : {}),
      ...(settings.cloudOpticsFit ? { cloudOpticsFit: settings.cloudOpticsFit } : {}),
      gpuSpectralTransforms: cpuSpectral ? 'none' : (gpuSpectralGroup ?? 'all'),
      precipitationEvaporation,
      maximumAbsoluteError: moistLimits,
      cases: settings.stepS === undefined
        ? [await exerciseRadiativeStep(device, 450, suite, settings), await exerciseRadiativeStep(device, 900, suite, settings)]
        : [await exerciseRadiativeStep(device, settings.stepS, suite, settings)],
    }
  }
  if (suite === 'moist') return {
    scope: 'Short fixed-SST T21 moist aquaplanet; mixed CPU–GPU dynamics and FP64 CPU moist physics vs FP64 CPU',
    maximumAbsoluteError: moistLimits,
    budgetLimits: moistBudgetLimits,
    cases: [await exerciseMoistStep(device, 450), await exerciseMoistStep(device, 900)],
  }
  if (suite === 'scalar') return {
    scope: 'Isolated T21 scalar analysis and synthesis on the 32 × 64 Gaussian grid; GPU FP32 vs CPU FP64',
    ...await exerciseScalarSpectralTransform(device),
  }
  if (suite === 'vector') return {
    scope: 'Isolated T21 gradient, vector analysis and wind reconstruction; GPU FP32 vs CPU FP64',
    ...await exerciseVectorSpectralTransform(device),
  }
  const coupled = suite === 'coupled'
  return {
    scope: coupled
      ? 'T21 ten-layer dry atmosphere; FP32 GPU gravity half-steps and RK3 spectral transforms, FP64 CPU tendencies and state updates'
      : 'T21 ten-layer dry atmosphere; FP32 GPU gravity half-steps, FP64 CPU RK3 residual',
    maximumAbsoluteError: coupled ? coupledLimits : maximumAbsoluteError,
    maximumRelativeMassError,
    surfaceBoundary: settings.syntheticTerrain ? 'analytic degree-one geopotential' : 'flat',
    cases: [await exerciseStep(device, 450, coupled, settings.syntheticTerrain), await exerciseStep(device, 900, coupled, settings.syntheticTerrain)],
  }
}

/** Select the requested WebGPU adapter, run the probe and release the device. */
async function run(settings: ProbeSettings) {
  const { hardware, software } = settings
  const gpu = await (software ? detectSoftwareWebGpu() : detectWebGpu())
  if (!gpu) throw new Error('No WebGPU adapter in the worker')
  const { adapter, kind } = gpu
  const { vendor, architecture, device: deviceName, description } = adapter.info
  const isFallbackAdapter = kind === 'unknown' ? undefined : kind === 'software'
  if ((hardware && isFallbackAdapter !== false) || (software && isFallbackAdapter !== true)) {
    throw new Error(`Unexpected adapter classification: ${vendor}, fallback=${isFallbackAdapter}`)
  }
  const adapterInfo = { vendor, architecture, device: deviceName, description, isFallbackAdapter }
  if (settings.checkpointAdapter && (Object.keys(adapterInfo) as (keyof AdapterInfo)[]).some(key =>
    adapterInfo[key] !== settings.checkpointAdapter?.[key])) throw new Error('Checkpoint WebGPU adapter does not match')
  const device = await adapter.requestDevice()
  device.pushErrorScope('validation')
  try {
    const result = await exerciseSuite(device, settings, adapterInfo)
    const error = await device.popErrorScope()
    if (error) throw new Error(error.message)
    return {
      adapter: adapterInfo,
      ...result,
    }
  } finally {
    device.destroy()
  }
}

/** Run the requested verification suite and return its report or error to the host. */
self.onmessage = ({ data }: MessageEvent<ProbeSettings>) => {
  void run(data).then(report => self.postMessage({ report }), (error: unknown) => self.postMessage({ error: String(error) }))
}
