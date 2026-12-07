import { dirname } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createServer } from 'vite'

const dayS = 86_400
const { values } = parseArgs({ options: {
  days: { type: 'string' },
  'surface-sensible-heat': { type: 'boolean' },
  'boundary-layer-mixing': { type: 'boolean' },
  'moist-temperature-relaxation': { type: 'boolean' },
} })
const days = Number(values.days ?? 2)
const durationS = days * dayS
if (!Number.isSafeInteger(days) || days <= 0 || !Number.isSafeInteger(durationS)) {
  throw new RangeError('--days must be a positive whole number of model days within safe integer range')
}
const dailyEnabled = values.days !== undefined
const stepsS = [900, 450]
const relativeTolerance = 1e-12
const dryMassToleranceKgPerM2 = 1e-9
const dryWorkSampleS = 3600
const dryWorkFields = ['relaxationWPerM2', 'dragWPerM2', 'diffusionWPerM2']
const sensibleEnabled = values['surface-sensible-heat']
const mixingEnabled = values['boundary-layer-mixing']
const moistRelaxationEnabled = values['moist-temperature-relaxation']

function compare(core, coarse, fine, dailyGrids) {
  const { areaMean, grid } = core.transform
  const coarseGrid = dailyGrids?.[0] ?? core.readGrid(coarse.dry)
  const fineGrid = dailyGrids?.[1] ?? core.readGrid(fine.dry)
  const meanSquare = (first, second) => areaMean(first.map((value, point) => (value - second[point]) ** 2))
  const meanLayers = select => {
    const squares = coarseGrid.layers.map((_, layer) => meanSquare(select(coarse, coarseGrid, layer), select(fine, fineGrid, layer)))
    return Math.sqrt(squares.reduce((sum, square) => sum + square, 0) / squares.length)
  }
  return {
    surfacePressurePa: Math.sqrt(meanSquare(coarseGrid.surfacePressurePa, fineGrid.surfacePressurePa)),
    temperatureK: meanLayers((_state, snapshot, layer) => snapshot.layers[layer].temperatureK),
    waterVaporKgPerKg: meanLayers((state, _snapshot, layer) =>
      state.moisture.mixingRatioKgPerKg.subarray(layer * grid.points, (layer + 1) * grid.points)),
    ...(dailyGrids ? { windVectorMPerS: Math.hypot(
      meanLayers((_state, snapshot, layer) => snapshot.layers[layer].windMPerS.east),
      meanLayers((_state, snapshot, layer) => snapshot.layers[layer].windMPerS.north),
    ) } : {}),
  }
}

function describeGrid({ surfacePressurePa, layers }) {
  const pressureRangePa = [Math.min(...surfacePressurePa), Math.max(...surfacePressurePa)]
  const temperatureRangeK = [Infinity, -Infinity]
  let maximumWindSpeedMPerS = 0
  for (const { temperatureK, windMPerS } of layers) {
    temperatureRangeK[0] = Math.min(temperatureRangeK[0], ...temperatureK)
    temperatureRangeK[1] = Math.max(temperatureRangeK[1], ...temperatureK)
    for (let point = 0; point < surfacePressurePa.length; point++) {
      maximumWindSpeedMPerS = Math.max(maximumWindSpeedMPerS, Math.hypot(windMPerS.east[point], windMPerS.north[point]))
    }
  }
  const passed = [...pressureRangePa, ...temperatureRangeK, maximumWindSpeedMPerS].every(Number.isFinite)
    && pressureRangePa[0] > 0 && temperatureRangeK[0] > 0
  return { pressureRangePa, temperatureRangeK, maximumWindSpeedMPerS, passed }
}

function relativeResidual(residual, scale) {
  return residual === 0 && scale === 0 ? 0 : Math.abs(residual) / scale
}

function createLedger(stepS, initialWater, initialDryEnergyJPerM2) {
  let dryEnergyJPerM2 = initialDryEnergyJPerM2
  let minimumMixingRatioKgPerKg = initialWater.minimumMixingRatioKgPerKg
  let dryStageChangeJPerM2 = 0
  let netSeaInputKgPerM2 = 0
  let sumAbsoluteNetSeaInputKgPerM2 = 0
  let rainfallKgPerM2 = 0
  let releasedHeatJPerM2 = 0
  let projectedHeatJPerM2 = 0
  let appliedHeatJPerM2 = 0
  let storageRoundoffBoundJPerM2 = 0
  let maximumDryMassErrorKgPerM2 = 0
  const sensible = {
    netHeatJPerM2: 0, absoluteHeatJPerM2: 0, projectedHeatJPerM2: 0, appliedHeatJPerM2: 0,
    sumAbsoluteProjectionResidualJPerM2: 0, sumAbsoluteStorageResidualJPerM2: 0, storageRoundoffBoundJPerM2: 0,
  }
  const mixing = {
    absoluteColumnHeatResidualJPerM2: 0, absoluteColumnWaterResidualKgPerM2: 0,
    absoluteLayerHeatChangeJPerM2: 0, absoluteLayerWaterChangeKgPerM2: 0,
    columnHeatRoundoffAllowanceJPerM2: 0, columnWaterRoundoffAllowanceKgPerM2: 0,
    sumAbsoluteProjectionResidualJPerM2: 0, appliedHeatJPerM2: 0,
    sumAbsoluteStorageResidualJPerM2: 0, storageRoundoffBoundJPerM2: 0,
  }
  const sampledDryWork = Object.fromEntries(dryWorkFields.map(field => [field, 0]))
  function record(budget, nextDryEnergyJPerM2, minimumRatio, previousRates, rates) {
    dryStageChangeJPerM2 += budget.dryStageEnergyJPerM2 - dryEnergyJPerM2
    dryEnergyJPerM2 = nextDryEnergyJPerM2
    netSeaInputKgPerM2 += budget.netSeaInputKgPerM2
    sumAbsoluteNetSeaInputKgPerM2 += Math.abs(budget.netSeaInputKgPerM2)
    rainfallKgPerM2 += budget.rainfallKgPerM2
    releasedHeatJPerM2 += budget.releasedHeatJPerM2
    projectedHeatJPerM2 += budget.projectedHeatJPerM2
    appliedHeatJPerM2 += budget.appliedHeatJPerM2
    storageRoundoffBoundJPerM2 += budget.storageRoundoffBoundJPerM2
    if (budget.surfaceSensibleHeat) {
      const heat = budget.surfaceSensibleHeat
      sensible.netHeatJPerM2 += heat.netHeatJPerM2
      sensible.absoluteHeatJPerM2 += heat.absoluteHeatJPerM2
      sensible.projectedHeatJPerM2 += heat.projectedHeatJPerM2
      sensible.appliedHeatJPerM2 += heat.appliedHeatJPerM2
      sensible.sumAbsoluteProjectionResidualJPerM2 += Math.abs(heat.projectedHeatJPerM2 - heat.netHeatJPerM2)
      sensible.sumAbsoluteStorageResidualJPerM2 += Math.abs(heat.appliedHeatJPerM2 - heat.projectedHeatJPerM2)
      sensible.storageRoundoffBoundJPerM2 += heat.storageRoundoffBoundJPerM2
    }
    if (budget.boundaryLayerMixing) {
      const mixed = budget.boundaryLayerMixing
      mixing.absoluteColumnHeatResidualJPerM2 += mixed.absoluteColumnHeatResidualJPerM2
      mixing.absoluteColumnWaterResidualKgPerM2 += mixed.absoluteColumnWaterResidualKgPerM2
      mixing.absoluteLayerHeatChangeJPerM2 += mixed.absoluteLayerHeatChangeJPerM2
      mixing.absoluteLayerWaterChangeKgPerM2 += mixed.absoluteLayerWaterChangeKgPerM2
      mixing.columnHeatRoundoffAllowanceJPerM2 += mixed.columnHeatRoundoffAllowanceJPerM2
      mixing.columnWaterRoundoffAllowanceKgPerM2 += mixed.columnWaterRoundoffAllowanceKgPerM2
      mixing.sumAbsoluteProjectionResidualJPerM2 += Math.abs(mixed.projectedHeatJPerM2 - mixed.netHeatJPerM2)
      mixing.appliedHeatJPerM2 += mixed.appliedHeatJPerM2
      mixing.sumAbsoluteStorageResidualJPerM2 += Math.abs(mixed.appliedHeatJPerM2 - mixed.projectedHeatJPerM2)
      mixing.storageRoundoffBoundJPerM2 += mixed.storageRoundoffBoundJPerM2
    }
    maximumDryMassErrorKgPerM2 = Math.max(maximumDryMassErrorKgPerM2, budget.maximumDryMassErrorKgPerM2)
    minimumMixingRatioKgPerKg = Math.min(minimumMixingRatioKgPerKg, minimumRatio)
    if (rates) for (const field of dryWorkFields) sampledDryWork[field] += (previousRates[field] + rates[field]) * dryWorkSampleS / 2
  }
  function report(finalWater, requireActivity) {
    const waterResidualKgPerM2 = finalWater.waterKgPerM2 - initialWater.waterKgPerM2 - netSeaInputKgPerM2 + rainfallKgPerM2
    const projectionResidualJPerM2 = projectedHeatJPerM2 - releasedHeatJPerM2
    const storageResidualJPerM2 = appliedHeatJPerM2 - projectedHeatJPerM2
    const dryEnergyChangeJPerM2 = dryEnergyJPerM2 - initialDryEnergyJPerM2
    const energyLedgerResidualJPerM2 = dryEnergyChangeJPerM2 - dryStageChangeJPerM2 - appliedHeatJPerM2 - sensible.appliedHeatJPerM2
      - mixing.appliedHeatJPerM2
    const relativeWaterResidual = Math.abs(waterResidualKgPerM2)
      / (initialWater.waterKgPerM2 + sumAbsoluteNetSeaInputKgPerM2 + rainfallKgPerM2)
    const relativeProjectionResidual = relativeResidual(projectionResidualJPerM2, releasedHeatJPerM2)
    const relativeEnergyLedgerResidual = Math.abs(energyLedgerResidualJPerM2)
      / (initialDryEnergyJPerM2 + releasedHeatJPerM2 + sensible.absoluteHeatJPerM2)
    const relativeSensibleProjectionResidual = relativeResidual(sensible.sumAbsoluteProjectionResidualJPerM2, sensible.absoluteHeatJPerM2)
    const relativeMixing = {
      relativeColumnHeatResidual: relativeResidual(mixing.absoluteColumnHeatResidualJPerM2, mixing.absoluteLayerHeatChangeJPerM2),
      relativeColumnWaterResidual: relativeResidual(mixing.absoluteColumnWaterResidualKgPerM2, mixing.absoluteLayerWaterChangeKgPerM2),
      relativeProjectionResidual: relativeResidual(mixing.sumAbsoluteProjectionResidualJPerM2, mixing.absoluteLayerHeatChangeJPerM2),
  }
  const sampledDryWorkJPerM2 = Object.fromEntries(dryWorkFields.map(field => [field.replace('WPerM2', 'JPerM2'), sampledDryWork[field]]))
  const report = {
    stepS, initialWaterKgPerM2: initialWater.waterKgPerM2, finalWaterKgPerM2: finalWater.waterKgPerM2,
    netSeaInputKgPerM2, rainfallKgPerM2, waterResidualKgPerM2, relativeWaterResidual, minimumMixingRatioKgPerKg,
    finalSupersaturatedWaterKgPerM2: finalWater.supersaturatedWaterKgPerM2, maximumDryMassErrorKgPerM2,
    releasedHeatJPerM2, projectedHeatJPerM2, appliedHeatJPerM2, projectionResidualJPerM2, relativeProjectionResidual,
    storageResidualJPerM2, storageRoundoffBoundJPerM2,
    dryEnergyChangeJPerM2, dryStageChangeJPerM2, energyLedgerResidualJPerM2, relativeEnergyLedgerResidual,
    sampledDryWorkJPerM2,
    ...(sensibleEnabled ? { surfaceSensibleHeat: { ...sensible, relativeProjectionResidual: relativeSensibleProjectionResidual } } : {}),
    ...(mixingEnabled ? { boundaryLayerMixing: { ...mixing, ...relativeMixing } } : {}),
  }
  const passed = [...Object.values(report).filter(value => typeof value === 'number'), ...Object.values(sampledDryWorkJPerM2)]
    .every(Number.isFinite)
    && (!requireActivity || (rainfallKgPerM2 > 0 && sumAbsoluteNetSeaInputKgPerM2 > 0))
    && Math.max(relativeWaterResidual, relativeProjectionResidual, relativeEnergyLedgerResidual) <= relativeTolerance
    && Math.abs(storageResidualJPerM2) <= storageRoundoffBoundJPerM2
    && maximumDryMassErrorKgPerM2 <= dryMassToleranceKgPerM2
    && (!sensibleEnabled || (Object.values(sensible).every(Number.isFinite) && (!requireActivity || sensible.absoluteHeatJPerM2 > 0)
      && relativeSensibleProjectionResidual <= relativeTolerance
      && sensible.sumAbsoluteStorageResidualJPerM2 <= sensible.storageRoundoffBoundJPerM2))
    && (!mixingEnabled || (Object.values(mixing).every(Number.isFinite)
      && (!requireActivity || (mixing.absoluteLayerHeatChangeJPerM2 > 0 && mixing.absoluteLayerWaterChangeKgPerM2 > 0))
      && mixing.absoluteColumnHeatResidualJPerM2 <= mixing.columnHeatRoundoffAllowanceJPerM2 + relativeTolerance * mixing.absoluteLayerHeatChangeJPerM2
      && mixing.absoluteColumnWaterResidualKgPerM2 <= mixing.columnWaterRoundoffAllowanceKgPerM2 + relativeTolerance * mixing.absoluteLayerWaterChangeKgPerM2
      && relativeMixing.relativeProjectionResidual <= relativeTolerance
      && mixing.sumAbsoluteStorageResidualJPerM2 <= mixing.storageRoundoffBoundJPerM2))
  return { ...report, passed }
  }
  return { record, report }
}

function createRun(model, stepS) {
  const { core } = model
  let state = model.initialState()
  let water = model.waterBudget(state)
  let dryEnergyJPerM2 = core.budgets(state.dry).dryEnergyJPerM2
  let lastDryRates = core.energyRates(state.dry)
  let elapsedS = 0
  const total = createLedger(stepS, water, dryEnergyJPerM2)

  function advanceTo(endS) {
    const daily = dailyEnabled ? createLedger(stepS, water, dryEnergyJPerM2) : null
    while (elapsedS < endS) {
      elapsedS += stepS
      let result
      try {
        result = model.step(state, stepS)
      } catch (cause) {
        throw new Error(`Moist step failed at ${elapsedS} s (${stepS} s step)`, { cause })
      }
      const { state: next, budget } = result
      state = next
      dryEnergyJPerM2 = core.budgets(state.dry).dryEnergyJPerM2
      let minimumRatio = Infinity
      for (const ratio of state.moisture.mixingRatioKgPerKg) {
        if (!Number.isFinite(ratio) || ratio < 0) throw new RangeError(`Invalid vapor at ${elapsedS} s (${stepS} s step)`)
        minimumRatio = Math.min(minimumRatio, ratio)
      }
      if (!Number.isFinite(dryEnergyJPerM2)) throw new RangeError(`Invalid dry energy at ${elapsedS} s (${stepS} s step)`)
      const rates = elapsedS % dryWorkSampleS === 0 ? core.energyRates(state.dry) : null
      total.record(budget, dryEnergyJPerM2, minimumRatio, lastDryRates, rates)
      daily?.record(budget, dryEnergyJPerM2, minimumRatio, lastDryRates, rates)
      if (rates) lastDryRates = rates
      if (!dailyEnabled && elapsedS % dayS === 0) console.error(`Moist aquaplanet: day ${elapsedS / dayS} (${stepS} s)`)
    }
    water = model.waterBudget(state)
    return daily?.report(water, false)
  }
  return { advanceTo, report: () => total.report(water, true), state: () => state }
}

const server = await createServer({
  root: dirname(fileURLToPath(import.meta.url)), configFile: false, logLevel: 'silent',
  server: { middlewareMode: true, watch: null, hmr: false },
})
try {
  const { createT21MoistAquaplanet, ALL_MOIST_PROCESSES } = await server.ssrLoadModule('/src/eps/moistAquaplanet.ts')
  const processes = {
    ...ALL_MOIST_PROCESSES,
    ...(sensibleEnabled ? { surfaceSensibleHeat: true } : {}),
    ...(mixingEnabled ? { boundaryLayerMixing: true } : {}),
    ...(moistRelaxationEnabled ? { moistTemperatureRelaxation: true } : {}),
  }
  const model = createT21MoistAquaplanet(processes)
  const [coarse, fine] = stepsS.map(stepS => createRun(model, stepS))
  const checkpoints = []
  const reportIntervalS = dailyEnabled ? dayS : durationS
  for (let elapsedS = reportIntervalS; elapsedS <= durationS; elapsedS += reportIntervalS) {
    const coarseBudget = coarse.advanceTo(elapsedS)
    const fineBudget = fine.advanceTo(elapsedS)
    if (!dailyEnabled) break
    const grids = [coarse, fine].map(run => model.core.readGrid(run.state().dry))
    const [coarseFields, fineFields] = grids.map(describeGrid)
    const rmsDifference = compare(model.core, coarse.state(), fine.state(), grids)
    const passed = coarseBudget.passed && fineBudget.passed && coarseFields.passed && fineFields.passed
      && Object.values(rmsDifference).every(Number.isFinite)
    checkpoints.push({ elapsedS, coarse: { budget: coarseBudget, fields: coarseFields },
      fine: { budget: fineBudget, fields: fineFields }, rmsDifference, passed })
    console.error(`Moist aquaplanet: day ${elapsedS / dayS}/${days} (${stepsS.join(' s vs ')} s): ${passed ? 'pass' : 'fail'}`)
  }
  const endRmsDifference = checkpoints.at(-1)?.rmsDifference ?? compare(model.core, coarse.state(), fine.state())
  const coarseReport = coarse.report()
  const fineReport = fine.report()
  const passed = coarseReport.passed && fineReport.passed && Object.values(endRmsDifference).every(Number.isFinite)
    && checkpoints.every(checkpoint => checkpoint.passed)
  console.log(JSON.stringify({
    durationS, dryWorkSampleS, stepsS, processes, relativeTolerance, dryMassToleranceKgPerM2,
    coarse: coarseReport, fine: fineReport, endRmsDifference, ...(dailyEnabled ? { checkpoints } : {}), passed,
  }, null, 2))
  if (!passed) process.exitCode = 1
} finally {
  await server.close()
}
