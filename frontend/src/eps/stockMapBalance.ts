export interface EpsEnergyFlux {
  readonly toaWPerM2: number
  readonly surfaceWPerM2: number
}

export interface EpsEnergyYear extends EpsEnergyFlux {
  readonly year: number
}

export type EpsBalance = { status: 'collecting'; yearsNeeded: number }
  | { status: 'balanced' | 'drifting'; driftWPerM2PerYear: number }
  | { status: 'unavailable' }

const meanYears = 10
const slopeYears = 5
const averagedSlopes = 30
export const minimumYears = meanYears + slopeYears - 1
export const epsEnergyYearLimit = minimumYears + averagedSlopes - 1
const toleranceWPerM2PerYear = 0.0005

/** Validate an optional diagnostic independently of the atmosphere state. */
export function validEpsEnergyFlux(flux: EpsEnergyFlux) {
  return Number.isFinite(flux?.toaWPerM2) && Number.isFinite(flux?.surfaceWPerM2)
}

/** Measure the trend in the magnitude of the running mean, as in ExoPlaSim. */
function balanceDrift(series: readonly number[]) {
  const runningMeans: number[] = []
  for (let end = meanYears; end <= series.length; end++) {
    const sum = series.slice(end - meanYears, end).reduce((total, value) => total + value, 0)
    runningMeans.push(Math.abs(sum / meanYears))
  }
  let slopeSum = 0
  for (let end = slopeYears; end <= runningMeans.length; end++) {
    // Five equally spaced observations have centered coordinates -2, -1, 0, 1, 2.
    const [a, b, , d, e] = runningMeans.slice(end - slopeYears, end)
    slopeSum += (-2 * a - b + d + 2 * e) / 10
  }
  return Math.abs(slopeSum / (runningMeans.length - slopeYears + 1))
}

/** Compare the two energy trends in the most recent consecutive orbital years. */
export function assessEpsBalance(history: readonly EpsEnergyYear[]): EpsBalance {
  const years = history.slice(-epsEnergyYearLimit)
  if (years.length < minimumYears) return { status: 'collecting', yearsNeeded: minimumYears - years.length }
  const driftWPerM2PerYear = Math.max(balanceDrift(years.map(year => year.toaWPerM2)),
    balanceDrift(years.map(year => year.surfaceWPerM2)))
  return { status: driftWPerM2PerYear < toleranceWPerM2PerYear ? 'balanced' : 'drifting', driftWPerM2PerYear }
}

/** Convert twelve consecutive complete months to step-weighted annual fluxes. */
export function annualEpsEnergy(months: readonly {
  modelDate: { year: number; month: number }; step: number; fromStep: number; energy?: EpsEnergyFlux
}[], year: number): EpsEnergyYear | undefined {
  if (months.length !== 12) return
  let steps = 0
  let toaSum = 0
  let surfaceSum = 0
  for (const [index, month] of months.entries()) {
    const count = month.step - month.fromStep
    if (!month.energy || !validEpsEnergyFlux(month.energy) || month.modelDate.year !== year ||
      month.modelDate.month !== index + 1 || count <= 0 || (index > 0 && months[index - 1].step !== month.fromStep)) return
    steps += count
    toaSum += count * month.energy.toaWPerM2
    surfaceSum += count * month.energy.surfaceWPerM2
  }
  return { year, toaWPerM2: toaSum / steps, surfaceWPerM2: surfaceSum / steps }
}
