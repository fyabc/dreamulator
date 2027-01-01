// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { solveSphericalHeat } from './sphericalHeat.ts'
import { earthOrogenPlanet, type OrogenPlanet } from './orogenPlanet.ts'

/** Monthly mid-month winds, with east and north components in metres per second. */
export interface TemperatureWind {
  eastMs: Float64Array
  northMs: Float64Array
  /** Test the two temperature treatments of wind independently. */
  seasonalTransport?: boolean
  nearSurfaceAdvection?: boolean
}

const months = 12
const thermalWindScale = 0.068 * 1e7
const secondsPerDay = 86_400

/** Prepare the annual wind and departures at the start of each month for the energy balance. */
export function prepareTemperatureWind(wind: TemperatureWind, rows: number, columns: number, radiusM: number) {
  const size = rows * columns
  const eastMs = new Float64Array(size)
  const northMs = new Float64Array(size)
  for (let month = 0; month < months; month++) {
    for (let point = 0; point < size; point++) {
      eastMs[point] += wind.eastMs[month * size + point] / months
      northMs[point] += wind.northMs[month * size + point] / months
    }
  }
  const northScale = thermalWindScale / (radiusM * Math.PI / rows)
  const eastScale = Float64Array.from({ length: rows }, (_, row) =>
    thermalWindScale / (radiusM * Math.sin(Math.PI * (row + 0.5) / rows) * 2 * Math.PI / columns))
  const eastDeparture = wind.eastMs.map((value, index) => {
    const month = Math.floor(index / size)
    const point = index % size
    const prior = (month + months - 1) % months * size + point
    return ((value + wind.eastMs[prior]) / 2 - eastMs[point]) * eastScale[Math.floor(point / columns)]
  })
  const northDeparture = wind.northMs.map((value, index) => {
    const month = Math.floor(index / size)
    const point = index % size
    const prior = (month + months - 1) % months * size + point
    return ((value + wind.northMs[prior]) / 2 - northMs[point]) * northScale
  })
  return { annual: { eastMs, northMs, velocityScale: thermalWindScale, radiusM }, eastDeparture, northDeparture }
}

/** Evaluate upwind temperature transport by the portion of wind omitted from the annual operator. */
export function seasonalWindHeating(
  point: number, index: number, temperature: Float64Array, columns: number,
  wind: ReturnType<typeof prepareTemperatureWind>,
): number {
  const rowStart = point - point % columns
  const left = point > rowStart ? point - 1 : rowStart + columns - 1
  const right = point < rowStart + columns - 1 ? point + 1 : rowStart
  const u = wind.eastDeparture[index]
  const v = wind.northDeparture[index]
  const local = temperature[point]
  const zonal = Math.abs(u) * (temperature[u > 0 ? left : right] - local)
  const upwind = v > 0 ? point + columns : point - columns
  return zonal + (upwind >= 0 && upwind < temperature.length ? Math.abs(v) * (temperature[upwind] - local) : 0)
}

/** Carry potential temperature along the low-level wind and relax it toward the local surface. */
export function advectNearSurfaceTemperature(
  temperature: Float64Array, land: Float64Array, landHeightKm: Float64Array, lapse: Float64Array,
  sunByRow: Float64Array, phaseIce: (temperatureC: number) => number,
  wind: TemperatureWind, month: number, columns: number, planet: OrogenPlanet,
) {
  const size = temperature.length
  const rows = size / columns
  const exchange = new Float64Array(size)
  const potentialOffset = new Float64Array(size)
  const potential = new Float64Array(size)
  const source = new Float64Array(size)
  const zero = new Float64Array(size)
  const stableSunScale = Math.max(Number.EPSILON, planet.fluxAtSemimajorAxisWm2 / 10)
  const dryLapseCPerKm = 9.8 * (planet.gravityMs2 / earthOrogenPlanet.gravityMs2)
  for (let row = 0; row < rows; row++) {
    const stableFraction = Math.max(0, Math.min(1, 2 - sunByRow[row] / stableSunScale))
    const stable = stableFraction ** 2 * (3 - 2 * stableFraction)
    const landExchange = 1 / (0.5 + 2.5 * stable)
    for (let point = row * columns; point < (row + 1) * columns; point++) {
      const openWater = (1 - land[point]) * (1 - phaseIce(temperature[point]))
      exchange[point] = openWater + (1 - openWater) * landExchange
      potentialOffset[point] = (dryLapseCPerKm - lapse[point]) * land[point] * landHeightKm[point]
      potential[point] = temperature[point] + potentialOffset[point]
      source[point] = exchange[point] * potential[point]
    }
  }
  const start = month * size
  const end = start + size
  // Scale both reaction and transport by one day; this leaves the steady solution unchanged.
  solveSphericalHeat({ real: source, imag: zero }, rows, columns, zero, exchange, 0, 0, 0, {
    initial: { real: potential, imag: zero }, relativeTolerance: 1e-4, referenceRelaxation: true, lineRelaxationAfter: 6,
    advection: {
      eastMs: wind.eastMs.subarray(start, end), northMs: wind.northMs.subarray(start, end),
      velocityScale: secondsPerDay, radiusM: planet.radiusM,
    },
  })
  for (let point = 0; point < size; point++) {
    temperature[point] += land[point] * (source[point] - potentialOffset[point] - temperature[point])
  }
}
