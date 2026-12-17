import { expect, test } from 'vitest'
import { seawaterFreezingTemperatureK } from '../eps/seaIce.ts'
import { solveRotationIceColumnCycle } from './rotationPeriodicIce.ts'
import { seaIceThicknessLimitM } from './seaIcePhysics.ts'
import { createRotationIceResponse, rotationIceAlbedoOffset, rotationIceFromEnthalpy,
  rotationMosaicSkinK, rotationMosaicSkinSlope, rotationOceanEnthalpy } from './rotationSeaIce.ts'

const seconds = 6 * 86400
const freezingK = seawaterFreezingTemperatureK

test('closes the temperature endpoint even when the mean heat drift is already small', () => {
  const equilibriumK = freezingK + 5
  const initialK = equilibriumK + .01
  const column = solveRotationIceColumnCycle({
    seconds: 50 * 365.25 * 86400 / 12, oceanFraction: 1, landCapacityJm2K: 0, referenceSkinK: equilibriumK,
    surfaceLossWm2K: 4, surfaceForcingWm2: new Float64Array(12), iceSurfaceDifferenceWm2: new Float64Array(12),
  }, initialK, rotationOceanEnthalpy({ liquidK: initialK, skinK: initialK, thicknessM: 0 }))
  expect(column.closed).toBe(true)
  expect(column.skinDriftK).toBeLessThan(.005)
  expect(column.phases[column.phases.length - 1].state.skinK).toBeCloseTo(equilibriumK, 2)
})

test('records the basal heat needed to limit thickness during a long cold phase', () => {
  const cycle = solveRotationIceColumnCycle({
    seconds: 4 * 365.25 * 86400, oceanFraction: 1, landCapacityJm2K: 0, referenceSkinK: freezingK,
    surfaceLossWm2K: 3, surfaceForcingWm2: Float64Array.of(-180, -180, 180, 180),
    iceSurfaceDifferenceWm2: new Float64Array(4), limitIceThickness: true,
  }, freezingK)
  expect(cycle.closed).toBe(true)
  expect(Math.max(...cycle.phases.map(phase => phase.state.thicknessM))).toBe(seaIceThicknessLimitM)
  expect(cycle.phases.some(phase => phase.meltHeatWm2 > 0)).toBe(true)
})

test('bisects a long mixed-cell step when Newton stalls across a phase change', () => {
  const seconds = 1_314_899_999.999921
  const landCapacityJm2K = 8_905_241.306838335
  const ice = { liquidK: freezingK, skinK: 262.2621956697532, thicknessM: 9.012044349858657 }
  // This nearly land-only cell reaches both sides of the phase-change kink
  // during the linear heat solve for a 500-year solar day.
  const input = {
    seconds, landCapacityJm2K, oceanFraction: .0027725300293016675, referenceSkinK: 265.21735852005224,
    surfaceLossWm2K: 7.630625909041828 - landCapacityJm2K / seconds,
    surfaceForcingWm2: new Float64Array(3).fill(-265.44227875769934),
    iceSurfaceDifferenceWm2: new Float64Array(3).fill(-.0013357475321406076), limitIceThickness: true,
  }
  const cycle = solveRotationIceColumnCycle(input, ice.skinK, rotationOceanEnthalpy(ice))
  expect(cycle.closed).toBe(true)
  expect(cycle.phases.every(phase => Math.abs(phase.residualWm2) < 1e-7)).toBe(true)
})

test('a phase-dependent loss centred on the solution leaves the periodic heat balance unchanged', () => {
  const equilibriumK = freezingK + 2
  const state = { liquidK: equilibriumK, skinK: equilibriumK, thicknessM: 0 }
  const extra = Float64Array.of(0, 8, 36, 2)
  const cycle = solveRotationIceColumnCycle({ seconds, oceanFraction: 1, landCapacityJm2K: 0,
    referenceSkinK: freezingK, surfaceLossWm2K: 5, extraSurfaceLossWm2K: extra,
    surfaceForcingWm2: extra.map(slope => (5 + slope) * (equilibriumK - freezingK)),
    iceSurfaceDifferenceWm2: new Float64Array(extra.length),
  }, state.skinK, rotationOceanEnthalpy(state))
  expect(cycle.closed).toBe(true)
  for (const phase of cycle.phases) expect(phase.surfaceK).toBeCloseTo(equilibriumK, 9)
})

test('matches the skin tightly enough to recover a thin-ice energy bracket', () => {
  const column = solveRotationIceColumnCycle({
    seconds: 47647.94425087108,
    oceanFraction: .4926533325409802,
    referenceSkinK: 275.4340868606163,
    landCapacityJm2K: 4530605.740409046,
    surfaceLossWm2K: 7.389402090805962,
    extraSurfaceLossWm2K: Float64Array.of(0, 8.315661464397301, 14.824957527538647, 15.525769476346161,
      11.213288794034696, 6.181209004184557, .6618492880752349, 0, 0, 0, 0, 0),
    surfaceForcingWm2: Float64Array.of(408.51060037297253, 421.6657726938935, 254.60406314675689,
      -39.16307551616858, -302.81543986742724, -297.95661706506365, -276.0848771696015,
      -273.64304332480225, -277.46226377849746, -280.9496410859049, -159.59861570418758, 175.11524327344105),
    iceSurfaceDifferenceWm2: Float64Array.of(-217.72017008211907, -235.41733543068545, -187.1040336481712,
      -87.90152973190612, -3.7096151795497665, 0, 0, 0, 0, 0, -30.886774696389672, -139.40649317090913),
    limitIceThickness: true,
  }, 269.16294345264004, -12529950.391747952)
  expect(column.closed).toBe(true)
  expect(column.driftWm2).toBeLessThan(.002)
  expect(column.phases.some(phase => phase.state.thicknessM === 0)).toBe(true)
  expect(column.phases.some(phase => phase.state.thicknessM > 0)).toBe(true)
})

test('frozen water draws on the same heat budget as the sea surface', () => {
  const open = { liquidK: freezingK + .1, skinK: freezingK + .1, thicknessM: 0 }
  const result = createRotationIceResponse(open, seconds)(-70)
  expect(result.state.liquidK).toBe(freezingK)
  expect(result.state.skinK).toBeLessThan(freezingK)
  expect(result.state.thicknessM).toBeGreaterThan(0)
  expect(Math.abs(result.residualWm2)).toBeLessThan(1e-10)
  expect(rotationIceAlbedoOffset(result.state)).toBeGreaterThan(rotationIceAlbedoOffset(open))
})

test('surface warming pays for melting ice before warming the mixed layer', () => {
  const before = { liquidK: freezingK, skinK: freezingK - 1, thicknessM: .3 }
  const evaluate = createRotationIceResponse(before, seconds)
  const melting = evaluate(100)
  const open = evaluate(300)
  expect(melting.state.skinK).toBe(freezingK)
  expect(melting.state.thicknessM).toBeLessThan(before.thicknessM)
  expect(melting.state.liquidK).toBe(freezingK)
  expect(open.state.thicknessM).toBe(0)
  expect(open.state.skinK).toBeGreaterThan(freezingK)
  expect(Math.abs(open.residualWm2)).toBeLessThan(1e-10)
})

test('the frozen-skin linearization matches the implied temperature response', () => {
  const before = { liquidK: freezingK, skinK: freezingK - 8, thicknessM: .6 }
  const evaluate = createRotationIceResponse(before, seconds)
  const flux = -55
  const base = evaluate(flux)
  const warmed = evaluate(flux + .01)
  expect((warmed.state.skinK - base.state.skinK) / .01).toBeCloseTo(base.skinSlopeKPerWm2, 8)
  const restarted = rotationIceFromEnthalpy(rotationOceanEnthalpy(base.state), base.state.skinK)
  expect(restarted.thicknessM).toBeCloseTo(base.state.thicknessM, 11)
})

test('the partially iced surface response includes the changing exposed water area', () => {
  const before = { liquidK: freezingK, skinK: freezingK - 8, thicknessM: .25 }
  const evaluate = createRotationIceResponse(before, seconds)
  const base = evaluate(-10)
  const warmer = evaluate(-10 + 1e-5)
  expect(base.state.thicknessM).toBeLessThan(.5)
  const meanSkin = rotationMosaicSkinK(base.state)
  expect(meanSkin).toBeGreaterThan(base.state.skinK)
  expect(meanSkin).toBeLessThan(freezingK)
  const derivative = rotationMosaicSkinSlope(base.state, base.skinSlopeKPerWm2, seconds)
  expect((rotationMosaicSkinK(warmer.state) - meanSkin) / 1e-5).toBeCloseTo(derivative, 6)
})
