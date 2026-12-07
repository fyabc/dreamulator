import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import type { createT21SpectralTransform } from './spectralTransform'

type T21Grid = ReturnType<typeof createT21SpectralTransform>['grid']

export interface MoistTransportState {
  readonly dryAirMassKgPerM2: Float64Array
  readonly mixingRatioKgPerKg: Float64Array
}

export interface ClosedAirMassTransfers {
  readonly eastKg: Float64Array
  readonly southKg: Float64Array
  readonly downKg: Float64Array
}

interface MoistTransportResult {
  readonly state: MoistTransportState
  readonly horizontalVaporConvergenceKgPerM2?: Float64Array
}

type VaporReconstruction = 'upwind' | 'vertical' | 'all-faces'

const maximumTransportSubsteps = 64

/** Limit the reconstruction slope to prevent creating extrema at cell faces. */
function limitedSlope(above: number, center: number, below: number) {
  const fromAbove = center - above
  const toBelow = below - center
  if (Math.sign(fromAbove) !== Math.sign(toBelow)) return 0
  return Math.sign(fromAbove) * Math.min(2 * Math.abs(fromAbove), 2 * Math.abs(toBelow), Math.abs((below - above) / 2))
}

/** Reconstruct vapor mass at selected faces and limit the transfer to available water. */
function applyVaporReconstruction(previous: Float64Array, next: Float64Array, transfers: readonly Float64Array[],
  neighbors: readonly Int32Array[], oldAirKg: Float64Array, newAirKg: Float64Array, lowerBound: Float64Array,
  upperBound: Float64Array, pointAreaM2: Float64Array, horizontalConvergence?: Float64Array) {
  const points = pointAreaM2.length
  const allFaces = transfers.length > 1
  const gain = new Float64Array(previous.length)
  const loss = new Float64Array(previous.length)
  const corrections = transfers.map((flux, axis) => {
    const target = neighbors[axis]
    const correction = new Float64Array(previous.length)
    for (const [origin, air] of flux.entries()) {
      const neighbor = target[origin]
      if (neighbor < 0) continue
      if (axis === 0) {
        lowerBound[origin] = Math.min(lowerBound[origin], previous[neighbor])
        upperBound[origin] = Math.max(upperBound[origin], previous[neighbor])
        lowerBound[neighbor] = Math.min(lowerBound[neighbor], previous[origin])
        upperBound[neighbor] = Math.max(upperBound[neighbor], previous[origin])
      }
      if (air === 0) continue
      const donor = air > 0 ? origin : neighbor
      if (!allFaces && (donor < points || donor >= previous.length - points)) continue
      const slope = allFaces ? previous[neighbor] - previous[origin]
        : limitedSlope(previous[donor - points], previous[donor], previous[donor + points])
      const amount = Math.abs(air) * (1 - Math.abs(air) / oldAirKg[donor]) * slope / 2
      correction[origin] = amount
      if (amount > 0) {
        loss[origin] += amount
        gain[neighbor] += amount
      } else {
        gain[origin] -= amount
        loss[neighbor] -= amount
      }
    }
    return correction
  })
  for (let index = 0; index < next.length; index++) {
    const mass = newAirKg[index]
    const room = (1 - 8 * Number.EPSILON) * mass
    if (gain[index] > 0) gain[index] = Math.min(1, Math.max(0, upperBound[index] - next[index]) * room / gain[index])
    if (loss[index] > 0) loss[index] = Math.min(1, Math.max(0, next[index] - lowerBound[index]) * room / loss[index])
  }
  const inventoryCorrection = new Float64Array(next.length)
  for (const [axis, correction] of corrections.entries()) {
    const targets = neighbors[axis]
    for (const [origin, raw] of correction.entries()) {
      if (raw === 0) continue
      const neighbor = targets[origin]
      const amount = raw * (raw > 0 ? Math.min(loss[origin], gain[neighbor]) : Math.min(gain[origin], loss[neighbor]))
      inventoryCorrection[origin] -= amount
      inventoryCorrection[neighbor] += amount
      if (axis > 0 && horizontalConvergence) {
        horizontalConvergence[origin] -= amount / pointAreaM2[origin % points]
        horizontalConvergence[neighbor] += amount / pointAreaM2[neighbor % points]
      }
    }
  }
  for (const [index, amount] of inventoryCorrection.entries()) {
    if (amount !== 0) next[index] += amount / newAirKg[index]
  }
}

/** Initialize conservative vapor transport on the T21 Gaussian grid. */
export function createT21MoistTransport(grid: T21Grid, radiusM: number, reconstruction: VaporReconstruction = 'upwind') {
  const longitudeCount = grid.longitudesRad.length
  const sphereAreaM2 = 4 * Math.PI * radiusM ** 2
  if (radiusM <= 0 || !Number.isFinite(sphereAreaM2) || sphereAreaM2 === 0) {
    throw new RangeError('Expected a positive radius with finite sphere area')
  }
  const rowAreaM2 = grid.latitudeWeights.map(weight => sphereAreaM2 * weight / (2 * longitudeCount))
  const layerSize = grid.points
  const cells = layerSize * SIGMA_LAYER_COUNT
  const pointAreaM2 = Float64Array.from({ length: layerSize }, (_, point) => rowAreaM2[Math.floor(point / longitudeCount)])
  const downNeighbor = Int32Array.from({ length: cells }, (_, cell) => cell + layerSize < cells ? cell + layerSize : -1)
  const eastNeighbor = Int32Array.from({ length: cells }, (_, cell) => cell % longitudeCount === longitudeCount - 1
    ? cell + 1 - longitudeCount : cell + 1)
  const southNeighbor = Int32Array.from({ length: cells }, (_, cell) => cell % layerSize + longitudeCount < layerSize
    ? cell + longitudeCount : -1)
  const allFaces = reconstruction === 'all-faces'
  const reconstruct = reconstruction !== 'upwind'

  /** Move vapor with the integrated dry-air face transfers and optionally report layer convergence. */
  function transport(state: MoistTransportState, transfers: ClosedAirMassTransfers, trackHorizontalConvergence: boolean,
    allowSubsteps = true): MoistTransportResult {
    const { dryAirMassKgPerM2, mixingRatioKgPerKg } = state
    const { eastKg, southKg, downKg } = transfers
    if ([dryAirMassKgPerM2, mixingRatioKgPerKg, eastKg, southKg, downKg].some(field => field.length !== cells)) {
      throw new RangeError(`Expected ${cells} entries per T21 transport field`)
    }
    const incomingAirKg = new Float64Array(cells)
    const outgoingAirKg = new Float64Array(cells)
    const incomingVaporKg = new Float64Array(cells)
    const horizontalVaporConvergenceKgPerM2 = trackHorizontalConvergence ? new Float64Array(cells) : undefined
    const bounds = reconstruct ? { lower: mixingRatioKgPerKg.slice(), upper: mixingRatioKgPerKg.slice() } : undefined

    /** Record an oriented dry-air face transfer and provisional vapor transport. */
    function transferAir(origin: number, neighbor: number, massKg: number, horizontal: boolean) {
      if (massKg === 0) return
      if (!Number.isFinite(massKg)) throw new RangeError('Expected finite dry-air face transfer')
      if (neighbor < 0) throw new RangeError('Expected zero air transfer across a closed boundary')
      const donor = massKg > 0 ? origin : neighbor
      const receiver = massKg > 0 ? neighbor : origin
      const amountKg = Math.abs(massKg)
      outgoingAirKg[donor] += amountKg
      incomingAirKg[receiver] += amountKg
      const vaporKg = amountKg * mixingRatioKgPerKg[donor]
      incomingVaporKg[receiver] += vaporKg
      if (horizontal && horizontalVaporConvergenceKgPerM2) {
        horizontalVaporConvergenceKgPerM2[receiver] += vaporKg
        horizontalVaporConvergenceKgPerM2[donor] -= vaporKg
      }
      if (horizontal && bounds) {
        bounds.lower[origin] = Math.min(bounds.lower[origin], mixingRatioKgPerKg[neighbor])
        bounds.upper[origin] = Math.max(bounds.upper[origin], mixingRatioKgPerKg[neighbor])
        bounds.lower[neighbor] = Math.min(bounds.lower[neighbor], mixingRatioKgPerKg[origin])
        bounds.upper[neighbor] = Math.max(bounds.upper[neighbor], mixingRatioKgPerKg[origin])
      }
    }

    for (let index = 0; index < cells; index++) {
      transferAir(index, eastNeighbor[index], eastKg[index], true)
      transferAir(index, southNeighbor[index], southKg[index], true)
      transferAir(index, downNeighbor[index], downKg[index], false)
    }

    const nextDryAirKgPerM2 = new Float64Array(cells)
    const nextMixingRatioKgPerKg = new Float64Array(cells)
    const masses = reconstruct ? { before: new Float64Array(cells), after: new Float64Array(cells) } : undefined
    let needsSubsteps = false
    for (let index = 0; index < cells; index++) {
      const row = Math.floor((index % layerSize) / longitudeCount)
      const areaM2 = rowAreaM2[row]
      if (horizontalVaporConvergenceKgPerM2) horizontalVaporConvergenceKgPerM2[index] /= areaM2
      const airKg = dryAirMassKgPerM2[index] * areaM2
      const ratio = mixingRatioKgPerKg[index]
      if (!Number.isFinite(airKg) || airKg <= 0 || !Number.isFinite(ratio) || ratio < 0) {
        throw new RangeError('Expected positive dry-air mass and nonnegative water-vapor mixing ratio')
      }
      if (incomingAirKg[index] === 0 && outgoingAirKg[index] === 0) {
        nextDryAirKgPerM2[index] = dryAirMassKgPerM2[index]
        nextMixingRatioKgPerKg[index] = ratio
        continue
      }
      const remainingAirKg = airKg - outgoingAirKg[index]
      const nextAirKg = remainingAirKg + incomingAirKg[index]
      if (!(nextAirKg > 0 && Number.isFinite(nextAirKg))) throw new RangeError('Dry-air transfers imply a nonpositive or nonfinite final mass')
      if (remainingAirKg < 0) {
        if (!allowSubsteps) throw new RangeError('Dry-air transport substep exceeds the available mass')
        needsSubsteps = true
        continue
      }
      if (masses) {
        masses.before[index] = airKg
        masses.after[index] = nextAirKg
      }
      nextDryAirKgPerM2[index] = nextAirKg / areaM2
      nextMixingRatioKgPerKg[index] = (remainingAirKg * ratio + incomingVaporKg[index]) / nextAirKg
    }
    if (needsSubsteps) {
      let maximumDrainRatio = 0
      for (let index = 0; index < cells; index++) {
        if (outgoingAirKg[index] === 0) continue
        const row = Math.floor((index % layerSize) / longitudeCount)
        const initialAirKg = dryAirMassKgPerM2[index] * rowAreaM2[row]
        const finalAirKg = initialAirKg - outgoingAirKg[index] + incomingAirKg[index]
        const drainRatio = finalAirKg >= initialAirKg ? outgoingAirKg[index] / initialAirKg : incomingAirKg[index] / finalAirKg
        maximumDrainRatio = Math.max(maximumDrainRatio, drainRatio)
      }
      const substeps = 1 + Math.floor(maximumDrainRatio)
      if (substeps > maximumTransportSubsteps) throw new RangeError('Dry-air transfers require a smaller dynamics time step')
      const divided = { eastKg: eastKg.map(value => value / substeps), southKg: southKg.map(value => value / substeps),
        downKg: downKg.map(value => value / substeps) }
      let substate = state
      horizontalVaporConvergenceKgPerM2?.fill(0)
      for (let index = 0; index < substeps; index++) {
        const substep = transport(substate, divided, trackHorizontalConvergence, false)
        substate = substep.state
        const convergence = substep.horizontalVaporConvergenceKgPerM2
        if (horizontalVaporConvergenceKgPerM2 && convergence) {
          for (let cell = 0; cell < cells; cell++) horizontalVaporConvergenceKgPerM2[cell] += convergence[cell]
        }
      }
      return { state: substate, horizontalVaporConvergenceKgPerM2 }
    }
    if (bounds && masses) applyVaporReconstruction(mixingRatioKgPerKg, nextMixingRatioKgPerKg,
      allFaces ? [downKg, eastKg, southKg] : [downKg], allFaces ? [downNeighbor, eastNeighbor, southNeighbor] : [downNeighbor],
      masses.before, masses.after, bounds.lower, bounds.upper, pointAreaM2, horizontalVaporConvergenceKgPerM2)
    return { state: { dryAirMassKgPerM2: nextDryAirKgPerM2, mixingRatioKgPerKg: nextMixingRatioKgPerKg },
      horizontalVaporConvergenceKgPerM2 }
  }

  return {
    /** Return the advected moisture state from one set of dry-air transfers. */
    advance: (state: MoistTransportState, transfers: ClosedAirMassTransfers) => transport(state, transfers, false).state,
    /** Return the advected moisture and the associated convergence for the column supply. */
    advanceWithConvergence: (state: MoistTransportState, transfers: ClosedAirMassTransfers) => transport(state, transfers, true),
  }
}
