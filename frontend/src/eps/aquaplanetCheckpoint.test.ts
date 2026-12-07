import { expect, it } from 'vitest'
import { decodeAquaplanetCheckpoint, encodeAquaplanetCheckpoint, type AquaplanetCheckpoint } from './aquaplanetCheckpoint'
import { createCoupledSpectralVapor } from './coupledSpectralVapor'
import type { AsyncMoistDynamics } from './moistAquaplanet'
import { checkRadiationStep, createRadiationProbeModel } from './radiativeAquaplanetProbe'
import { seawaterFreezingTemperatureK } from './seaIce'

/** Build a checkpoint with coupled atmosphere, cloud, ocean and ice state. */
function createCheckpoint() {
  const model = createRadiationProbeModel('cumulus-convection', true, true, true)
  const state = model.initialState()
  state.atmosphere.dry.surfacePressureAnomalyPa.imaginary[0] = -0
  state.seaIce!.snowWaterKgPerM2[1] = 0.123456789012345
  state.seaIce!.pendingBasalCoolingJPerM2[3] = 10.0123456789
  state.seaIce!.concentration[1] = 0.234567890123456
  state.seaIce!.thicknessM[1] = 0.2
  state.seaIce!.skinTemperatureK[1] = seawaterFreezingTemperatureK
  state.slabTemperatureK![1] = seawaterFreezingTemperatureK
  const initialWaterKgPerM2 = model.waterBudget(state.atmosphere).waterKgPerM2
  const checkpoint: AquaplanetCheckpoint = { stepS: 900, day: 1, state: { ...state, elapsedS: 86_400 }, initialWaterKgPerM2,
    finalWaterKgPerM2: initialWaterKgPerM2, cumulativeEvaporationKgPerM2: 0, cumulativeAbsoluteSeaExchangeKgPerM2: 0,
    cumulativeRainKgPerM2: 0 }
  return { checkpoint, points: model.core.transform.grid.points }
}

it('round-trips all staged wet and dry fields without altering FP64 bits or signed zero', () => {
  const { checkpoint, points } = createCheckpoint()
  const restored = decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(checkpoint), 900, points, true)
  expect(encodeAquaplanetCheckpoint(restored)).toBe(encodeAquaplanetCheckpoint(checkpoint))
  expect(Object.is(restored.state.atmosphere.dry.surfacePressureAnomalyPa.imaginary[0], -0)).toBe(true)
  expect(restored.state.seaIce?.snowWaterKgPerM2[1]).toBe(0.123456789012345)
  expect(restored.state.seaIce?.pendingBasalCoolingJPerM2[3]).toBe(10.0123456789)
  expect(restored.state.seaIce?.concentration[1]).toBe(0.234567890123456)
})

it('restores the diagnosed clouds used by radiation on the next step and rejects cross-mode resumes', () => {
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', { stockRadiationOrder: true })
  const stepS = 900
  const { state } = model.step(model.initialState(), stepS)
  const { checkpoint, points } = createCheckpoint()
  const saved = { ...checkpoint, state: { ...state, elapsedS: 86_400 } }
  const text = encodeAquaplanetCheckpoint(saved)
  const restored = decodeAquaplanetCheckpoint(text, stepS, points, true, false, false, true)
  expect(restored.state.radiationCloudHistory).toEqual(saved.state.radiationCloudHistory)
  expect(model.step(restored.state, stepS)).toEqual(model.step(saved.state, stepS))
  expect(() => decodeAquaplanetCheckpoint(text, stepS, points, true)).toThrow('radiation cloud checkpoint')
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(checkpoint), stepS, points, true, false, false, true))
    .toThrow('radiation cloud checkpoint')
  restored.state.radiationCloudHistory!.liquidMassFraction[0][0] = -1
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(restored), stepS, points, true, false, false, true))
    .toThrow('radiation cloud checkpoint')
}, 20_000)

it.each([false, true])('resumes both spectral vapor time levels with stock handoffs=%s', async stockHandoffs => {
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', { stockRadiationOrder: stockHandoffs })
  const { core, dryConfig } = model
  const { points } = core.transform.grid
  const stepS = 900
  const spectralStepS = 893.5413861386139
  const dynamics: AsyncMoistDynamics = {
    stepS,
    /** Use the test's reference semi-implicit operator for dry-only integration. */
    step: async (state, vapor) => core.stepSemiImplicit(state, stepS, vapor),
    /** Use the test's reference dry operator and retain mass transfers for moisture. */
    stepWithMassTransfers: async (state, vapor) => core.stepWithMassTransfers(state, stepS, 'semi-implicit', vapor),
  }
  const transport = createCoupledSpectralVapor(core, dryConfig, undefined, undefined, spectralStepS, stockHandoffs)
  /** Advance one restart-test step with the configured spectral moisture handoff. */
  const step = (state: ReturnType<typeof model.initialState>, vapor: typeof transport) => model.stepWithDynamics(state, dynamics, vapor.advance,
    stockHandoffs ? vapor.readCurrentVaporForPhysics(state.atmosphere) : undefined)
  const initial = { ...model.initialState(), elapsedS: 86_400 - 2 * stepS }
  const first = await step(initial, transport)
  await transport.finish(first.state.atmosphere.moisture)
  const currentVapor = transport.readCurrentVaporForPhysics(first.state.atmosphere)
  expect(currentVapor).not.toEqual(first.state.atmosphere.moisture.mixingRatioKgPerKg)
  expect(currentVapor.every(ratio => ratio >= 0)).toBe(true)
  const second = await step(first.state, transport)
  const moisture = second.state.atmosphere.moisture
  expect(() => transport.readCompletedHistory(first.state.atmosphere.moisture)).toThrow('completed wet step')
  const finishing = transport.finish(moisture)
  expect(() => transport.readCompletedHistory(moisture)).toThrow('completed wet step')
  await expect(transport.finish(moisture)).rejects.toThrow('spectral predictor')
  expect(await finishing).toBeLessThan(1e-12)
  const vaporHistory = transport.readCompletedHistory(moisture)
  expect(vaporHistory.current).not.toEqual(vaporHistory.previousFiltered)
  const checkpoint = { ...createCheckpoint().checkpoint, state: second.state, vaporHistory,
    finalWaterKgPerM2: model.waterBudget(second.state.atmosphere).waterKgPerM2 }
  const text = encodeAquaplanetCheckpoint(checkpoint)
  const restored = decodeAquaplanetCheckpoint(text, stepS, points, true, false, true, stockHandoffs)
  expect(encodeAquaplanetCheckpoint(restored)).toBe(text)
  const resumed = createCoupledSpectralVapor(core, dryConfig, undefined,
    { history: restored.vaporHistory!, moisture: restored.state.atmosphere.moisture, stepS }, spectralStepS, stockHandoffs)
  const continuousNext = await step(second.state, transport)
  const resumedNext = await step(restored.state, resumed)
  expect(resumedNext).toEqual(continuousNext)
  expect(await resumed.finish(resumedNext.state.atmosphere.moisture)).toBe(await transport.finish(continuousNext.state.atmosphere.moisture))
  checkRadiationStep(model, second.state, continuousNext, stepS)
  expect(resumed.readCompletedHistory(resumedNext.state.atmosphere.moisture))
    .toEqual(transport.readCompletedHistory(continuousNext.state.atmosphere.moisture))

  expect(() => decodeAquaplanetCheckpoint(text, stepS, points, true)).toThrow('spectral vapor checkpoint')
  const noHistory = encodeAquaplanetCheckpoint({ ...checkpoint, vaporHistory: undefined })
  expect(() => decodeAquaplanetCheckpoint(noHistory, stepS, points, true, false, true)).toThrow('spectral vapor checkpoint')
  const truncated = encodeAquaplanetCheckpoint({ ...checkpoint, vaporHistory: { ...vaporHistory, current: vaporHistory.current.slice(1) } })
  expect(() => decodeAquaplanetCheckpoint(truncated, stepS, points, true, false, true)).toThrow('spectral vapor checkpoint')
  restored.vaporHistory!.previousFiltered[0].real[0] = NaN
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(restored), stepS, points, true, false, true))
    .toThrow('spectral vapor checkpoint')
}, 20_000)

it('rejects a mismatched clock, ocean configuration, and nonfinite state', () => {
  const { checkpoint, points } = createCheckpoint()
  const text = encodeAquaplanetCheckpoint(checkpoint)
  expect(() => decodeAquaplanetCheckpoint(text, 450, points, true)).toThrow('time step')
  expect(() => decodeAquaplanetCheckpoint(text, 900, points, false)).toThrow('Invalid aquaplanet checkpoint')
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint({ ...checkpoint, day: 2 }), 900, points, true)).toThrow('time')
  checkpoint.state.seaIce!.pendingBasalCoolingJPerM2[3] = -1
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(checkpoint), 900, points, true)).toThrow('Invalid aquaplanet checkpoint')
  checkpoint.state.seaIce!.pendingBasalCoolingJPerM2[3] = 0
  checkpoint.state.seaIce!.concentration[1] = 1.1
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(checkpoint), 900, points, true)).toThrow('Invalid aquaplanet checkpoint')
  checkpoint.state.seaIce!.concentration[1] = 0.234567890123456
  checkpoint.state.atmosphere.moisture.mixingRatioKgPerKg[0] = NaN
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(checkpoint), 900, points, true)).toThrow('Invalid aquaplanet checkpoint')
})

it('resumes a mixed surface with every soil layer and reservoir, and rejects wrong land shapes', () => {
  const { checkpoint, points } = createCheckpoint()
  const oceanOnly = encodeAquaplanetCheckpoint(checkpoint)
  const landMask = new Uint8Array(points)
  landMask[0] = 1
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', {
    land: { mask: landMask, initialTemperatureK: 266, initialSoilWaterKgPerM2: 70, initialSnowWaterKgPerM2: 3 },
  })
  const initial = model.initialState()
  const updated = model.step(initial, 900).state
  expect(updated.seaIce?.skinTemperatureK[0]).toBe(initial.seaIce?.skinTemperatureK[0])
  const state = { ...updated, elapsedS: 86_400 }
  state.seaIce!.concentration[1] = 0.73
  state.seaIce!.thicknessM[1] = 0.08
  state.seaIce!.skinTemperatureK[1] = seawaterFreezingTemperatureK
  state.slabTemperatureK![1] = seawaterFreezingTemperatureK
  state.land!.temperatureK[2][0] += 0.123456789012345
  const currentWaterKgPerM2 = model.waterBudget(state.atmosphere).waterKgPerM2
  const mixed = { ...checkpoint, state, finalWaterKgPerM2: currentWaterKgPerM2 }
  const text = encodeAquaplanetCheckpoint(mixed)
  const restored = decodeAquaplanetCheckpoint(text, 900, points, true, true)
  expect(encodeAquaplanetCheckpoint(restored)).toBe(text)
  expect(model.step(restored.state, 900)).toEqual(model.step(state, 900))
  expect(() => decodeAquaplanetCheckpoint(oceanOnly, 900, points, true, true)).toThrow('Invalid aquaplanet checkpoint')
  expect(() => decodeAquaplanetCheckpoint(text, 900, points, true)).toThrow('Invalid aquaplanet checkpoint')
  restored.state.seaIce!.skinTemperatureK[1] = 0
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(restored), 900, points, true, true)).toThrow('Invalid aquaplanet checkpoint')
  state.land!.soilWaterKgPerM2[0] = -0.1
  expect(() => decodeAquaplanetCheckpoint(encodeAquaplanetCheckpoint(mixed), 900, points, true, true)).toThrow('Invalid aquaplanet checkpoint')
})
