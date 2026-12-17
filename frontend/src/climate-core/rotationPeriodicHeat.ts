/** Two heat reservoirs coupled locally, with conservative bulk-air redistribution on the sphere. */
export interface RotationLinearHeat {
  area: Float64Array
  surfaceCapacityJm2K: Float64Array
  airCapacityJm2K: Float64Array
  surfaceLossWm2K: Float64Array
  airLossWm2K: Float64Array
  airToSurfaceWm2K: Float64Array
  surfaceToAirWm2K: Float64Array
  airRedistributionWm2K: Float64Array
}

export interface RotationHeatPhases {
  surface: Float64Array[]
  air: Float64Array[]
}

type HeatClock = 'continuous' | 'backward-euler'
const turn = 2 * Math.PI

/** Midpoint fraction of the endpoint change under a constant flux and linear heat loss. */
export function thermalMidpointWeight(seconds: number, capacityJm2K: number, lossWm2K: number) {
  return 1 / (1 + Math.exp(-seconds * Math.max(0, lossWm2K) / (2 * capacityJm2K)))
}

/**
 * Solve one frequency. The local surface unknown is eliminated first.
 * The weighted atmospheric mean leaves a single complex scalar coupling.
 */
function solveMode(model: RotationLinearHeat, rateR: number, rateI: number,
  surfaceR: Float64Array, surfaceI: Float64Array, airR: Float64Array, airI: Float64Array) {
  const { area, surfaceCapacityJm2K, airCapacityJm2K, surfaceLossWm2K, airLossWm2K,
    airToSurfaceWm2K, surfaceToAirWm2K, airRedistributionWm2K } = model
  const invSurfaceR = new Float64Array(area.length)
  const invSurfaceI = new Float64Array(area.length)
  const airMeanResponseR = new Float64Array(area.length)
  const airMeanResponseI = new Float64Array(area.length)
  let numeratorR = 0
  let numeratorI = 0
  let denominatorR = 0
  let denominatorI = 0
  let weight = 0
  for (let i = 0; i < area.length; i++) {
    const sr = surfaceLossWm2K[i] + rateR * surfaceCapacityJm2K[i]
    const si = rateI * surfaceCapacityJm2K[i]
    const determinant = sr * sr + si * si
    const invR = invSurfaceR[i] = sr / determinant
    const invI = invSurfaceI[i] = -si / determinant
    const airCoupling = surfaceToAirWm2K[i]
    const feedback = airCoupling * airToSurfaceWm2K[i]
    const localLossR = airLossWm2K[i] + rateR * airCapacityJm2K[i] - feedback * invR
    const localLossI = rateI * airCapacityJm2K[i] - feedback * invI
    const redistribution = airRedistributionWm2K[i]
    const ar = localLossR + redistribution
    const ai = localLossI
    const norm = ar * ar + ai * ai
    const rhsR = airR[i] + airCoupling * (surfaceR[i] * invR - surfaceI[i] * invI)
    const rhsI = airI[i] + airCoupling * (surfaceR[i] * invI + surfaceI[i] * invR)
    airR[i] = (rhsR * ar + rhsI * ai) / norm
    airI[i] = (rhsI * ar - rhsR * ai) / norm
    airMeanResponseR[i] = redistribution * ar / norm
    airMeanResponseI[i] = -redistribution * ai / norm
    const w = area[i] * redistribution
    weight += w
    numeratorR += w * airR[i]
    numeratorI += w * airI[i]
    denominatorR += w * (localLossR * ar + localLossI * ai) / norm
    denominatorI += w * (localLossI * ar - localLossR * ai) / norm
  }
  const meanNorm = denominatorR * denominatorR + denominatorI * denominatorI
  const meanR = weight > 0 ? (numeratorR * denominatorR + numeratorI * denominatorI) / meanNorm : 0
  const meanI = weight > 0 ? (numeratorI * denominatorR - numeratorR * denominatorI) / meanNorm : 0
  if (!Number.isFinite(meanR) || !Number.isFinite(meanI)) throw new RangeError('Singular rotating heat balance')
  for (let i = 0; i < area.length; i++) {
    airR[i] += airMeanResponseR[i] * meanR - airMeanResponseI[i] * meanI
    airI[i] += airMeanResponseR[i] * meanI + airMeanResponseI[i] * meanR
    const rhsR = surfaceR[i] + airToSurfaceWm2K[i] * airR[i]
    const rhsI = surfaceI[i] + airToSurfaceWm2K[i] * airI[i]
    surfaceR[i] = rhsR * invSurfaceR[i] - rhsI * invSurfaceI[i]
    surfaceI[i] = rhsR * invSurfaceI[i] + rhsI * invSurfaceR[i]
  }
}

/** In-place continuous response for one real or complex forcing harmonic. */
export function solveRotationHeatMode(model: RotationLinearHeat, frequencyRadPerS: number,
  surfaceR: Float64Array, surfaceI: Float64Array, airR: Float64Array, airI: Float64Array) {
  solveMode(model, 0, frequencyRadPerS, surfaceR, surfaceI, airR, airI)
}

/** Resolve a whole linear thermal cycle from sampled forcing at equally spaced phases. */
export function solveRotationLinearHeatCycle(model: RotationLinearHeat, forcing: RotationHeatPhases,
  periodS: number, clock: HeatClock = 'continuous') {
  const points = model.area.length
  const count = forcing.surface.length
  const coefficients: Float64Array[] = Object.values(model)
  if (points === 0 || count < 3 || forcing.air.length !== count || !(periodS > 0 && Number.isFinite(periodS))
    || [...forcing.surface, ...forcing.air, ...coefficients].some(
      row => row.length !== points || row.some(value => !Number.isFinite(value)))) {
    throw new RangeError('Invalid periodic heat input')
  }
  const makePhases = () => Array.from({ length: count }, () => new Float64Array(points))
  const temperature = { surface: makePhases(), air: makePhases() }
  const tendency = { surface: makePhases(), air: makePhases() }
  const surfaceR = new Float64Array(points)
  const surfaceI = new Float64Array(points)
  const airR = new Float64Array(points)
  const airI = new Float64Array(points)
  for (let order = 0; order <= Math.floor(count / 2); order++) {
    surfaceR.fill(0)
    surfaceI.fill(0)
    airR.fill(0)
    airI.fill(0)
    const single = order === 0 || 2 * order === count
    const scale = (single ? 1 : 2) / count
    const angle = turn * order / count
    for (let j = 0; j < count; j++) {
      const c = scale * Math.cos(angle * j)
      const s = single ? 0 : -scale * Math.sin(angle * j)
      for (let i = 0; i < points; i++) {
        surfaceR[i] += c * forcing.surface[j][i]
        surfaceI[i] += s * forcing.surface[j][i]
        airR[i] += c * forcing.air[j][i]
        airI[i] += s * forcing.air[j][i]
      }
    }
    const stepS = periodS / count
    const rateR = clock === 'backward-euler' ? (1 - Math.cos(angle)) / stepS : 0
    const rateI = clock === 'backward-euler'
      ? (single ? 0 : Math.sin(angle)) / stepS : turn * order / periodS
    solveMode(model, rateR, rateI, surfaceR, surfaceI, airR, airI)
    for (let j = 0; j < count; j++) {
      const c = Math.cos(angle * j)
      const s = Math.sin(angle * j)
      for (let i = 0; i < points; i++) {
        const surface = c * surfaceR[i] - s * surfaceI[i]
        const air = c * airR[i] - s * airI[i]
        temperature.surface[j][i] += surface
        temperature.air[j][i] += air
        tendency.surface[j][i] += rateR * surface - rateI * (s * surfaceR[i] + c * surfaceI[i])
        tendency.air[j][i] += rateR * air - rateI * (s * airR[i] + c * airI[i])
      }
    }
  }
  return { temperature, tendency }
}
