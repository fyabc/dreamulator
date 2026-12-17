import { iceFusionHeatJPerM3, seaIceThicknessLimitM } from './seaIcePhysics.ts'
import { createRotationIceResponse, rotationIceAlbedoOffset, rotationIceFromEnthalpy, rotationOceanEnthalpy,
  rotationMosaicSkinK, rotationMosaicSkinSlope, type RotationSeaIceState } from './rotationSeaIce.ts'

interface RotationIceColumnForcing {
  readonly seconds: number
  readonly oceanFraction: number
  readonly landCapacityJm2K: number
  readonly referenceSkinK: number
  readonly surfaceLossWm2K: number
  /** Local linearization held for this shooting pass and centred by the caller. */
  readonly extraSurfaceLossWm2K?: Float64Array
  readonly surfaceForcingWm2: Float64Array
  readonly iceSurfaceDifferenceWm2: Float64Array
  readonly separateSkinTemperatures?: boolean
  readonly limitIceThickness?: boolean
}

const albedoRange = .75 - .1
const fluxToleranceWm2 = 1e-7
const closureToleranceWm2 = .002
const skinToleranceK = .005

/** Solve the heat flux of one phase with the previous ocean/ice reservoir supplied. */
function advancePhase(previous: RotationSeaIceState, input: RotationIceColumnForcing, phase: number) {
  const response = createRotationIceResponse(previous, input.seconds)
  const storage = input.landCapacityJm2K / input.seconds
  const surfaceLoss = input.surfaceLossWm2K + (input.extraSurfaceLossWm2K?.[phase] ?? 0)
  const loss = storage + surfaceLoss
  const iceShare = rotationIceAlbedoOffset(previous) / albedoRange
  const previousSurfaceK = input.separateSkinTemperatures ? rotationMosaicSkinK(previous) : previous.skinK
  const source = input.surfaceForcingWm2[phase] + storage * previousSurfaceK
    + surfaceLoss * input.referenceSkinK + input.iceSurfaceDifferenceWm2[phase] * iceShare
  let flux = (source - loss * previousSurfaceK) / input.oceanFraction
  let lower = -Infinity
  let upper = Infinity
  let residualWm2 = Infinity
  let skinK = previous.skinK
  for (let i = 0; i < 81; i++) {
    const value = response(flux)
    skinK = value.state.skinK
    const surfaceK = input.separateSkinTemperatures ? rotationMosaicSkinK(value.state) : value.state.skinK
    const residual = input.oceanFraction * flux + loss * surfaceK - source
    residualWm2 = residual
    if (Math.abs(residual) <= fluxToleranceWm2 && value.state.skinK > 0) {
      const excessM = input.limitIceThickness ? Math.max(0, value.state.thicknessM - seaIceThicknessLimitM) : 0
      const meltHeatWm2 = excessM * iceFusionHeatJPerM3 / input.seconds
      const state = excessM > 0 ? { ...value.state, thicknessM: seaIceThicknessLimitM } : value.state
      return { state, surfaceK, residualWm2: residual, iceAlbedoShare: iceShare, previousThicknessM: previous.thicknessM,
        meltHeatWm2 }
    }
    if (residual < 0) lower = flux
    else upper = flux
    // A long step can repeatedly send Newton updates to opposite sides of
    // the phase-change kink. Finish within its bracket using bisection.
    if (i >= 24) {
      if (!Number.isFinite(lower) || !Number.isFinite(upper)) break
      flux = lower + (upper - lower) / 2
      continue
    }
    const derivative = input.separateSkinTemperatures
      ? rotationMosaicSkinSlope(value.state, value.skinSlopeKPerWm2, input.seconds) : value.skinSlopeKPerWm2
    const guess = flux - residual / (input.oceanFraction + loss * derivative)
    flux = guess > lower && guess < upper ? guess : (lower + upper) / 2
  }
  throw new Error(`Periodic sea-ice phase ${phase} did not close its heat flux (${residualWm2} W/m², skin ${skinK} K, bracket ${lower} to ${upper})`)
}

/**
 * Determine the periodic initial energy from the return-map residual.
 * At a specified energy, the rapidly responding skin temperature is matched
 * across the phase boundary before evaluating the slower ocean/ice drift.
 */
export function solveRotationIceColumnCycle(input: RotationIceColumnForcing, initialSkinK: number,
  initialEnergyJm2 = 0) {
  const count = input.surfaceForcingWm2.length
  if (!(input.seconds > 0 && Number.isFinite(input.seconds) && input.oceanFraction > 0 && input.oceanFraction <= 1
    && input.landCapacityJm2K >= 0 && input.surfaceLossWm2K > 0 && count >= 3
    && input.iceSurfaceDifferenceWm2.length === count
    && (!input.extraSurfaceLossWm2K || (input.extraSurfaceLossWm2K.length === count
      && input.extraSurfaceLossWm2K.every(loss => loss >= 0 && Number.isFinite(loss)))))) {
    throw new RangeError('Invalid periodic ice column')
  }
  const cycle = shootPeriodicColumn(input, initialSkinK, initialEnergyJm2, skinToleranceK, 10)
  if (cycle.closed || !input.extraSurfaceLossWm2K) return cycle

  // A loose skin match can give inconsistent heat-drift signs at the same
  // trial energy. Refine the skin match before rebuilding the energy bracket.
  const maximumLoss = input.surfaceLossWm2K + Math.max(...input.extraSurfaceLossWm2K)
    + input.landCapacityJm2K / input.seconds
  const skinEvaluationTolerance = Math.min(skinToleranceK, fluxToleranceWm2 / maximumLoss)
  const consistent = shootPeriodicColumn(input, cycle.phases[count - 1].state.skinK, cycle.energyJm2,
    skinEvaluationTolerance, 40)
  return { ...(consistent.closed ? consistent : cycle), shots: cycle.shots + consistent.shots }
}

function shootPeriodicColumn(input: RotationIceColumnForcing, initialSkinK: number, initialEnergyJm2: number,
  skinEvaluationTolerance: number, skinSweepLimit: number) {
  const count = input.surfaceForcingWm2.length
  const period = count * input.seconds
  const phases: ReturnType<typeof advancePhase>[] = new Array(count)
  let shots = 0

  function shoot(energy: number, guessK: number) {
    let start = rotationIceFromEnthalpy(energy, guessK)
    let end = start
    let integratedSkinK = start.skinK
    for (let sweep = 0; sweep < skinSweepLimit; sweep++) {
      shots++
      integratedSkinK = start.skinK
      end = start
      for (let j = 0; j < count; j++) {
        phases[j] = advancePhase(end, input, j)
        end = phases[j].state
      }
      const closedSkin = rotationIceFromEnthalpy(energy, end.skinK)
      if (Math.abs(closedSkin.skinK - start.skinK) < skinEvaluationTolerance) break
      start = closedSkin
    }
    return { flux: (rotationOceanEnthalpy(end) - energy) / period,
      skinK: end.skinK, skinDrift: Math.abs(end.skinK - integratedSkinK) }
  }

  function endpointsClosed(result: ReturnType<typeof shoot>) {
    return Math.abs(result.flux) <= closureToleranceWm2 && result.skinDrift <= skinToleranceK
  }

  let energy = initialEnergyJm2
  let state = shoot(energy, initialSkinK)
  if (!endpointsClosed(state)) {
    // Bracket in the direction the energy would naturally evolve. This picks
    // the accessible branch when ice and water cycles can both persist.
    const direction = Math.sign(state.flux)
    let previousEnergy = energy
    let change = iceFusionHeatJPerM3 / 4
    let opposite = false
    for (let expansion = 0; expansion < 15; expansion++) {
      previousEnergy = energy
      energy += direction * change
      state = shoot(energy, state.skinK)
      if (endpointsClosed(state)) break
      opposite = state.flux * direction < 0
      if (opposite) break
      change *= 1.7
    }
    if (opposite) {
      let low = Math.min(previousEnergy, energy)
      let high = Math.max(previousEnergy, energy)
      for (let step = 0; step < 28 && !endpointsClosed(state); step++) {
        energy = (low + high) / 2
        state = shoot(energy, state.skinK)
        if (state.flux > 0) low = energy
        else high = energy
      }
    }
  }
  return { phases, shots, energyJm2: energy, driftWm2: Math.abs(state.flux), skinDriftK: state.skinDrift,
    closed: endpointsClosed(state) }
}
