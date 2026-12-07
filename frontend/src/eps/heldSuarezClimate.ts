import { createT21DryCore, type DryCoreState } from './dryCore'
import {
  BENCHMARK_DAY_S, HELD_SUAREZ_CONFIG, HELD_SUAREZ_DECAY_S, HELD_SUAREZ_INITIAL_CONDITION, heldSuarezInitialState,
} from './heldSuarez'
import { SIGMA_CENTERS } from './sigmaColumn'
import { T21_MODE_COUNT, type RealSpectrum } from './spectralTransform'

export const LEDGER_INTERVAL_S = 3600
const climateIntervalS = 6 * LEDGER_INTERVAL_S
const massTolerance = 1e-10
const forcing = Object.freeze({ heldSuarez: true, diffusionEfoldingS: HELD_SUAREZ_DECAY_S })
const climateFields = [
  'temperatureK', 'eastWindMPerS', 'eddyTemperatureVarianceK2',
  'northwardEddyHeatFluxKMPerS', 'northwardEddyMomentumFluxM2PerS2',
] as const
const workFields = {
  relaxationJPerM2: 'relaxationWPerM2', dragJPerM2: 'dragWPerM2', diffusionJPerM2: 'diffusionWPerM2',
  remainderJPerM2: 'remainderWPerM2',
} as const
type WorkField = keyof typeof workFields
const workNames = Object.keys(workFields) as WorkField[]
type ClimateProfiles = Record<typeof climateFields[number], Float64Array>
type DryCore = ReturnType<typeof createT21DryCore>
type DryGrid = DryCore['transform']['grid']
type DrySnapshot = ReturnType<DryCore['readGrid']>

export interface HeldSuarezClimatePlan {
  readonly stepS: number
  readonly days: number
  readonly spinupDays: number
  readonly windowDays: number
}

interface ClimateWindow {
  sampleCount: number
  sums: ClimateProfiles
}

interface ClimateCheckpoint {
  readonly plan: HeldSuarezClimatePlan
  readonly elapsedS: number
  readonly state: DryCoreState
  readonly windows: ClimateWindow[]
  readonly maximumRelativeMassDrift: number
  readonly workJPerM2: Record<WorkField, number>
}

/** Allocate a value under each reported climate field name. */
function fields<T>(create: () => T): Record<typeof climateFields[number], T> {
  return Object.fromEntries(climateFields.map(name => [name, create()])) as Record<typeof climateFields[number], T>
}

/** Diagnose zonal profiles of the benchmark atmosphere on the Gaussian grid. */
export function heldSuarezZonalSample(grid: DryGrid, snapshot: DrySnapshot): ClimateProfiles {
  const latitudeCount = grid.latitudesRad.length
  const longitudeCount = grid.longitudesRad.length
  const profiles = fields(() => new Float64Array(snapshot.layers.length * latitudeCount))
  for (const [level, { temperatureK, windMPerS: { east, north } }] of snapshot.layers.entries()) {
    for (let latitude = 0; latitude < latitudeCount; latitude++) {
      const index = level * latitudeCount + latitude
      const start = latitude * longitudeCount
      const end = start + longitudeCount
      let meanTemperature = 0
      let meanEast = 0
      let meanNorth = 0
      for (let point = start; point < end; point++) {
        meanTemperature += temperatureK[point] / longitudeCount
        meanEast += east[point] / longitudeCount
        meanNorth += north[point] / longitudeCount
      }
      let variance = 0
      let heatFlux = 0
      let momentumFlux = 0
      for (let point = start; point < end; point++) {
        const northEddy = north[point] - meanNorth
        const temperatureEddy = temperatureK[point] - meanTemperature
        variance += temperatureEddy ** 2 / longitudeCount
        heatFlux += northEddy * temperatureEddy / longitudeCount
        momentumFlux += northEddy * (east[point] - meanEast) / longitudeCount
      }
      profiles.temperatureK[index] = meanTemperature
      profiles.eastWindMPerS[index] = meanEast
      profiles.eddyTemperatureVarianceK2[index] = variance
      profiles.northwardEddyHeatFluxKMPerS[index] = heatFlux
      profiles.northwardEddyMomentumFluxM2PerS2[index] = momentumFlux
    }
  }
  return profiles
}

/** Check a restart field for its expected length and finite float64 values. */
function validBuffer(data: unknown, size: number): data is Float64Array {
  return data instanceof Float64Array && data.length === size && data.every(Number.isFinite)
}

/** Check both packed coefficient arrays in a benchmark spectrum. */
function validSpectrum(spectrum: RealSpectrum) {
  return validBuffer(spectrum?.real, T21_MODE_COUNT) && validBuffer(spectrum?.imaginary, T21_MODE_COUNT)
}

/** Add the source climate accumulators into the matching destination fields in place. */
function sumInto(target: ClimateProfiles, source: ClimateProfiles) {
  for (const field of climateFields) {
    const sums = target[field]
    for (let index = 0; index < sums.length; index++) sums[index] += source[field][index]
  }
}

/** Run or resume the dry benchmark and collect zonal climate and energy statistics. */
export function createHeldSuarezClimateRun(plan: HeldSuarezClimatePlan, checkpoint?: ClimateCheckpoint) {
  const { stepS, days, spinupDays, windowDays } = plan
  if (![stepS, days, spinupDays, windowDays, days * BENCHMARK_DAY_S].every(Number.isSafeInteger)
    || stepS <= 0 || LEDGER_INTERVAL_S % stepS !== 0 || spinupDays < 0 || days <= spinupDays
    || windowDays <= 0 || (days - spinupDays) % windowDays !== 0) {
    throw new RangeError('Use an hourly-dividing step and whole days with equally sized statistical windows')
  }
  const endS = days * BENCHMARK_DAY_S
  const spinupS = spinupDays * BENCHMARK_DAY_S
  const windowS = windowDays * BENCHMARK_DAY_S
  const samplesPerWindow = windowS / climateIntervalS
  const core = createT21DryCore(HELD_SUAREZ_CONFIG, forcing)
  const { grid } = core.transform
  const profileSize = grid.latitudesRad.length * SIGMA_CENTERS.length
  /** Allocate zeroed accumulators for all benchmark fields on the latitude-layer grid. */
  const newProfiles = () => fields(() => new Float64Array(profileSize))
  const initial = heldSuarezInitialState(core)
  const initialBudget = core.budgets(initial)

  /** Check that a time lies within the run and on a budget reporting boundary. */
  function validTime(timeS: number) {
    return Number.isSafeInteger(timeS) && timeS >= 0 && timeS <= endS && timeS % LEDGER_INTERVAL_S === 0
  }

  if (checkpoint) {
    const { plan: savedPlan, elapsedS, state, windows, maximumRelativeMassDrift, workJPerM2 } = checkpoint
    if (savedPlan?.stepS !== stepS || savedPlan?.days !== days || savedPlan?.spinupDays !== spinupDays
      || savedPlan?.windowDays !== windowDays || !validTime(elapsedS)) {
      throw new RangeError('Checkpoint plan or model clock does not match the requested run')
    }
    const expectedSamples = Math.max(0, Math.floor((Math.min(elapsedS, endS - climateIntervalS) - spinupS) / climateIntervalS) + 1)
    if (!validSpectrum(state?.surfacePressureAnomalyPa) || !Array.isArray(state.layers)
      || state.layers.length !== SIGMA_CENTERS.length || !state.layers.every(layer =>
        validSpectrum(layer?.vorticity) && validSpectrum(layer?.divergence) && validSpectrum(layer?.temperatureAnomalyK))
      || !Array.isArray(windows) || windows.length !== Math.ceil(expectedSamples / samplesPerWindow)
      || !windows.every((window, index) => window?.sampleCount === Math.min(samplesPerWindow, expectedSamples - index * samplesPerWindow)
        && climateFields.every(field => validBuffer(window.sums?.[field], profileSize)))
      || !Number.isFinite(maximumRelativeMassDrift) || maximumRelativeMassDrift < 0
      || !workNames.every(name => Number.isFinite(workJPerM2?.[name]))) {
      throw new TypeError('Invalid Held–Suarez checkpoint state, statistics or energy ledger')
    }
  }

  let elapsedS = checkpoint?.elapsedS ?? 0
  let state = checkpoint ? structuredClone(checkpoint.state) : initial
  const windows = checkpoint ? structuredClone(checkpoint.windows) : []
  let maximumRelativeMassDrift = checkpoint?.maximumRelativeMassDrift ?? 0
  const workJPerM2 = checkpoint ? { ...checkpoint.workJPerM2 } : {
    relaxationJPerM2: 0, dragJPerM2: 0, diffusionJPerM2: 0, remainderJPerM2: 0,
  }
  let budget = checkpoint ? core.budgets(state) : initialBudget
  let previousRate = getFiniteRate()

  /** Read the energy ledger rates and reject nonfinite terms at the current step. */
  function getFiniteRate() {
    const rates = core.energyRates(state)
    if (!Object.values(rates).every(Number.isFinite)) throw new Error(`Non-finite energy rate at ${elapsedS} s`)
    return rates
  }

  /** Add a sample to its climate window after spin-up when the sampling clock is due. */
  function sampleClimate() {
    if (elapsedS < spinupS || elapsedS >= endS || elapsedS % climateIntervalS !== 0) return
    const windowIndex = Math.floor((elapsedS - spinupS) / windowS)
    const window = windows[windowIndex] ?? (windows[windowIndex] = { sampleCount: 0, sums: newProfiles() })
    sumInto(window.sums, heldSuarezZonalSample(grid, core.readGrid(state)))
    window.sampleCount++
  }

  if (!checkpoint) sampleClimate()

  /** Integrate to a later reporting boundary and accumulate the work of the dry forcings. */
  function advanceTo(targetS: number) {
    if (!validTime(targetS) || targetS < elapsedS) throw new RangeError('Checkpoint targets must advance the clock on whole model hours')
    while (elapsedS < targetS) {
      state = core.stepSemiImplicit(state, stepS)
      elapsedS += stepS
      if (elapsedS % LEDGER_INTERVAL_S !== 0) continue
      budget = core.budgets(state)
      if (!Object.values(budget).every(Number.isFinite)) throw new Error(`Non-finite budget at ${elapsedS} s`)
      maximumRelativeMassDrift = Math.max(maximumRelativeMassDrift, Math.abs(budget.massKg / initialBudget.massKg - 1))
      const rate = getFiniteRate()
      for (const name of workNames) {
        const field = workFields[name]
        workJPerM2[name] += (previousRate[field] + rate[field]) * LEDGER_INTERVAL_S / 2
      }
      previousRate = rate
      sampleClimate()
    }
  }

  /** Divide the accumulated climate fields by the number of valid samples. */
  function summarize(sums: ClimateProfiles, count: number) {
    return Object.fromEntries(climateFields.map(name => [name, Array.from(sums[name], value => value / count)])) as
      Record<typeof climateFields[number], number[]>
  }

  /** Produce window and whole-run statistics from the collected climate and energy data. */
  function report() {
    const sums = newProfiles()
    let sampleCount = 0
    const windowReports = windows.map((window, index) => {
      sumInto(sums, window.sums)
      sampleCount += window.sampleCount
      return {
        startS: spinupS + index * windowS,
        endS: spinupS + (index + 1) * windowS,
        sampleCount: window.sampleCount,
        complete: window.sampleCount === samplesPerWindow,
        profiles: summarize(window.sums, window.sampleCount),
      }
    })
    const completeWindows = windowReports.filter(window => window.complete)
    const profiles = sampleCount > 0 ? summarize(sums, sampleCount) : null
    const windowStdDev = completeWindows.length > 1 ? Object.fromEntries(climateFields.map(name => [name,
      Array.from({ length: profileSize }, (_, index) => {
        const mean = completeWindows.reduce((total, window) => total + window.profiles[name][index], 0) / completeWindows.length
        const variance = completeWindows.reduce((total, window) => total + (window.profiles[name][index] - mean) ** 2, 0)
        return Math.sqrt(variance / completeWindows.length)
      }),
    ])) : null
    const globalProfiles = profiles && Object.fromEntries(climateFields.map(name => [name,
      SIGMA_CENTERS.map((_, level) => grid.latitudeWeights.reduce((sum, weight, latitude) =>
        sum + weight * profiles[name][level * grid.latitudesRad.length + latitude] / 2, 0)),
    ]))
    const dryEnergyChangeJPerM2 = budget.dryEnergyJPerM2 - initialBudget.dryEnergyJPerM2
    return {
      plan: { ...plan }, elapsedS, complete: elapsedS === endS,
      config: HELD_SUAREZ_CONFIG, forcing, initialCondition: HELD_SUAREZ_INITIAL_CONDITION,
      ledgerIntervalS: LEDGER_INTERVAL_S, climateIntervalS,
      budget: {
        ...budget, maximumRelativeMassDrift, massTolerance, massPassed: maximumRelativeMassDrift <= massTolerance,
        dryEnergyChangeJPerM2, workJPerM2: { ...workJPerM2 },
        timeAndSamplingResidualJPerM2: dryEnergyChangeJPerM2 - workNames.reduce((sum, name) => sum + workJPerM2[name], 0),
      },
      sigma: SIGMA_CENTERS, latitudesDeg: grid.latitudesRad.map(radian => radian * 180 / Math.PI),
      latitudeWeights: grid.latitudeWeights,
      sampleCount, profiles, globalProfiles, windows: windowReports, windowStdDev,
    }
  }

  /** Copy the run state, clock and accumulated diagnostics into a resumable checkpoint. */
  function saveCheckpoint(): ClimateCheckpoint {
    return structuredClone({ plan: { ...plan }, elapsedS, state, windows, maximumRelativeMassDrift, workJPerM2 })
  }

  return { advanceTo, report, saveCheckpoint,
    /** Expose the current model time in seconds. */
    get elapsedS() { return elapsedS } }
}
