import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createServer } from 'vite'

const sampleIntervalS = 3600
const comparisonIntervalS = 6 * sampleIntervalS
const massTolerance = 1e-10
const stepTolerance = 0.01
const rateNames = ['relaxationWPerM2', 'dragWPerM2', 'diffusionWPerM2', 'remainderWPerM2']

function compareFields(core, first, second) {
  const squared = (left, right) => core.transform.areaMean(left.map((value, point) => (value - right[point]) ** 2))
  const layerRms = select => Math.sqrt(first.layers.reduce((sum, layer, index) =>
    sum + squared(select(layer), select(second.layers[index])) / first.layers.length, 0,
  ))
  return {
    surfacePressurePa: Math.sqrt(squared(first.surfacePressurePa, second.surfacePressurePa)),
    temperatureK: layerRms(layer => layer.temperatureK),
    eastWindMPerS: layerRms(layer => layer.windMPerS.east),
    northWindMPerS: layerRms(layer => layer.windMPerS.north),
  }
}

function createRun(core, initial, stepS) {
  const initialBudget = core.budgets(initial)
  let state = initial
  let previous = core.energyRates(state)
  const cumulative = Object.fromEntries(rateNames.map(name => [name, 0]))
  let maximumRelativeMassDrift = 0

  function sample() {
    for (let elapsed = 0; elapsed < sampleIntervalS; elapsed += stepS) state = core.stepSemiImplicit(state, stepS)
    const budget = core.budgets(state)
    if (!Object.values(budget).every(Number.isFinite)) throw new Error(`Non-finite budget at step ${stepS} s`)
    maximumRelativeMassDrift = Math.max(maximumRelativeMassDrift, Math.abs(budget.massKg / initialBudget.massKg - 1))
    const rate = core.energyRates(state)
    if (!Object.values(rate).every(Number.isFinite)) throw new Error(`Non-finite energy rate at step ${stepS} s`)
    for (const name of rateNames) cumulative[name] += (previous[name] + rate[name]) * sampleIntervalS / 2
    previous = rate
    return budget
  }

  function report(budget) {
    const dryEnergyChangeJPerM2 = budget.dryEnergyJPerM2 - initialBudget.dryEnergyJPerM2
    const energyWorkJPerM2 = Object.fromEntries(rateNames.map(name => [name.replace('WPerM2', 'JPerM2'), cumulative[name]]))
    return {
      ...budget, stepS, maximumRelativeMassDrift, dryEnergyChangeJPerM2, energyWorkJPerM2,
      timeAndSamplingResidualJPerM2: dryEnergyChangeJPerM2 - Object.values(cumulative).reduce((sum, value) => sum + value, 0),
    }
  }

  return { sample, report, snapshot: () => core.readGrid(state) }
}

async function main() {
  const { values } = parseArgs({ options: {
    days: { type: 'string', default: '5' }, 'step-seconds': { type: 'string', default: '900' },
  } })
  const days = Number(values.days)
  const coarseStepS = Number(values['step-seconds'])
  const fineStepS = coarseStepS / 2
  if (!Number.isSafeInteger(days) || days <= 0 || !Number.isInteger(fineStepS) || fineStepS <= 0
    || sampleIntervalS % coarseStepS !== 0) {
    throw new RangeError('Use positive whole days and an even coarse step that divides 3600 s')
  }

  const server = await createServer({
    root: dirname(fileURLToPath(import.meta.url)), configFile: false, logLevel: 'silent',
    server: { middlewareMode: true, watch: null, hmr: false },
  })
  try {
    const { createT21DryCore } = await server.ssrLoadModule('/src/eps/dryCore.ts')
    const { BENCHMARK_DAY_S, HELD_SUAREZ_CONFIG, HELD_SUAREZ_DECAY_S, HELD_SUAREZ_INITIAL_CONDITION, heldSuarezInitialState } =
      await server.ssrLoadModule('/src/eps/heldSuarez.ts')
    const durationS = days * BENCHMARK_DAY_S
    if (!Number.isSafeInteger(durationS)) throw new RangeError('Duration in seconds exceeds safe integer range')
    const forcing = { heldSuarez: true, diffusionEfoldingS: HELD_SUAREZ_DECAY_S }
    const core = createT21DryCore(HELD_SUAREZ_CONFIG, forcing)
    const initial = heldSuarezInitialState(core)
    const initialGrid = core.readGrid(initial)
    const coarse = createRun(core, initial, coarseStepS)
    const fine = createRun(core, initial, fineStepS)
    const checkpoints = []
    const maximumRelativeStepDifference = {}
    let passed = true
    for (let elapsedS = sampleIntervalS; elapsedS <= durationS; elapsedS += sampleIntervalS) {
      const coarseBudget = coarse.sample()
      const fineBudget = fine.sample()
      if (elapsedS % comparisonIntervalS !== 0) continue
      const coarseGrid = coarse.snapshot()
      const fineGrid = fine.snapshot()
      const rmsDifference = compareFields(core, coarseGrid, fineGrid)
      const fineRmsChange = compareFields(core, fineGrid, initialGrid)
      for (const [field, error] of Object.entries(rmsDifference)) {
        const change = fineRmsChange[field]
        const relative = change > 0 ? error / change : error === 0 ? 0 : Infinity
        if (!Number.isFinite(relative)) throw new Error(`Undefined step difference for ${field} at ${elapsedS} s`)
        maximumRelativeStepDifference[field] = Math.max(maximumRelativeStepDifference[field] ?? 0, relative)
        passed &&= relative <= stepTolerance
      }
      const coarseReport = coarse.report(coarseBudget)
      const fineReport = fine.report(fineBudget)
      passed &&= Math.max(coarseReport.maximumRelativeMassDrift, fineReport.maximumRelativeMassDrift) <= massTolerance
      checkpoints.push({ elapsedS, coarse: coarseReport, fine: fineReport, rmsDifference, fineRmsChange })
      if (elapsedS % BENCHMARK_DAY_S === 0) {
        console.error(`Held–Suarez: day ${elapsedS / BENCHMARK_DAY_S}/${days} (${coarseStepS} s vs ${fineStepS} s)`)
      }
    }
    const report = {
      config: HELD_SUAREZ_CONFIG, forcing, initialCondition: HELD_SUAREZ_INITIAL_CONDITION,
      durationS, sampleIntervalS, comparisonIntervalS, massTolerance, stepTolerance,
      maximumRelativeStepDifference, passed, checkpoints,
    }
    console.log(JSON.stringify(report, null, 2))
    if (!passed) process.exitCode = 1
  } finally {
    await server.close()
  }
}

await main()
