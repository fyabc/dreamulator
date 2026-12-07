import type { createT21SpectralTables } from './spectralTransform'

type GaussianGrid = ReturnType<typeof createT21SpectralTables>['grid']

const routingSpeedMPerS = 4.2
const routingSlopeExponent = 0.18

interface StockRunoffRates {
  readonly eastPerS: Float64Array
  readonly southPerS: Float64Array
}

/** Provide row and cyclic longitude indexing for the T21 runoff graph. */
function routingGrid(grid: GaussianGrid) {
  const width = grid.longitudesRad.length
  return { width,
    /** Return the latitude row of a flattened runoff cell index. */
    row: (point: number) => Math.floor(point / width),
    /** Find the eastward neighbour with longitude wrapping. */
    eastOf: (point: number) => point % width === width - 1 ? point - width + 1 : point + 1 }
}

/** Fill terrain depressions and derive conservative edge-transfer rates from the routed slopes. */
export function createStockRunoffRouting(grid: GaussianGrid, radiusM: number, mask: Uint8Array, geopotentialM2PerS2: Float64Array) {
  if (grid.points !== mask.length || grid.points !== geopotentialM2PerS2.length || mask.every(value => value === 1)
    || !(radiusM > 0 && Number.isFinite(radiusM)) || geopotentialM2PerS2.some(value => !Number.isFinite(value))) {
    throw new RangeError('Stock routing requires a Gaussian surface with at least one ocean outlet')
  }
  const { width, row, eastOf } = routingGrid(grid)
  /** Find the westward neighbour with longitude wrapping. */
  const westOf = (point: number) => point % width === 0 ? point + width - 1 : point - 1
  let filled = geopotentialM2PerS2.map((value, point) => mask[point] ? Math.max(0, value) : -1)
  let updated = new Float64Array(grid.points)
  for (;;) {
    let changed = false
    filled.forEach((value, point) => {
      const adjacentMinimum = Math.min(filled[eastOf(point)], filled[westOf(point)],
        filled[point + width] ?? Infinity, filled[point - width] ?? Infinity)
      const isPit = mask[point] !== 0 && value <= adjacentMinimum
      updated[point] = isPit ? adjacentMinimum + 1 : value
      changed ||= isPit
    })
    if (!changed) break
    ;[filled, updated] = [updated, filled]
  }

  const eastLengthM = grid.latitudesRad.map(latitude => 2 * Math.PI * radiusM * Math.cos(latitude) / width)
  const southLengthM = grid.latitudesRad.map((latitude, index) => (latitude - grid.latitudesRad[index + 1]) * radiusM)
  /** Convert the filled downhill slope of an edge to a signed transfer rate per second. */
  const edgeRate = (origin: number, destination: number, lengthM: number) => {
    const slope = (filled[origin] - filled[destination]) / lengthM
    return Math.sign(slope) * routingSpeedMPerS * Math.abs(slope) ** routingSlopeExponent / lengthM
  }
  const eastPerS = filled.map((_, point) => edgeRate(point, eastOf(point), eastLengthM[row(point)]))
  const southPerS = filled.map((_, point) => point + width < grid.points
    ? edgeRate(point, point + width, southLengthM[row(point)]) : 0)
  return createStockRiverTransport(grid, mask, { eastPerS, southPerS })
}

/** Build river transport from supplied eastward and southward edge rates. */
export function createStockRiverTransport(grid: GaussianGrid, mask: Uint8Array, { eastPerS, southPerS }: StockRunoffRates) {
  if ([mask, eastPerS, southPerS].some(field => field.length !== grid.points)) throw new RangeError('Invalid stock river routing fields')
  const { width, row, eastOf } = routingGrid(grid)
  /** Route soil runoff and existing river storage and diagnose the delivery to the ocean. */
  function advance(previousRiverWaterKgPerM2: Float64Array, runoffFromSoilKgPerM2: Float64Array, stepS: number) {
    if (previousRiverWaterKgPerM2.length !== grid.points || runoffFromSoilKgPerM2.length !== grid.points
      || !(Number.isFinite(stepS) && stepS > 0)) throw new RangeError('Invalid stock runoff state or step')
    const waterChange = runoffFromSoilKgPerM2.slice()
    /** Read the relative Gaussian cell area for conservation accounting. */
    const area = (point: number) => grid.latitudeWeights[row(point)]
    /** Accumulate an oriented river transfer in mass units according to the sign of the edge rate. */
    const transfer = (first: number, second: number, ratePerS: number) => {
      if (ratePerS === 0) return
      const [from, to] = ratePerS > 0 ? [first, second] : [second, first]
      if (mask[from] === 0) return
      const depthKgPerM2 = Math.abs(ratePerS) * stepS * previousRiverWaterKgPerM2[from]
      waterChange[from] -= depthKgPerM2
      waterChange[to] += depthKgPerM2 * area(from) / area(to)
    }
    eastPerS.forEach((rate, point) => transfer(point, eastOf(point), rate))
    southPerS.subarray(0, grid.points - width).forEach((rate, point) => transfer(point, point + width, rate))
    const riverWaterKgPerM2 = waterChange.map((change, point) => mask[point] ? previousRiverWaterKgPerM2[point] + change : 0)
    const oceanRunoffKgPerM2 = waterChange.map((change, point) => mask[point] ? 0 : change)
    return { riverWaterKgPerM2, oceanRunoffKgPerM2 }
  }

  return { advance, eastPerS, southPerS }
}
