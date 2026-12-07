import { assert, describe, expect, it, vi } from 'vitest'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import * as kuoConvection from './kuoConvection'
import { ALL_MOIST_PROCESSES, createT21MoistAquaplanet, type MoistAquaplanetState } from './moistAquaplanet'
import { exchangeSurfaceMoisture, saturationMixingRatioKgPerKg, tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'

const OFF = { advection: false, surfaceExchange: false, condensation: false }
const BOTTOM_LAYER = SIGMA_LAYER_COUNT - 1
const STEP_S = 900
const TOLERANCE = 1e-12

/** Replace the lowest-layer humidity while retaining the initialized dry mass. */
function withLowerLayerHumidity(initial: MoistAquaplanetState, bottomFactor: number) {
  const { dryAirMassKgPerM2, mixingRatioKgPerKg } = initial.moisture
  const bottomStart = mixingRatioKgPerKg.length * BOTTOM_LAYER / SIGMA_LAYER_COUNT
  return {
    dry: initial.dry,
    moisture: { dryAirMassKgPerM2, mixingRatioKgPerKg: mixingRatioKgPerKg.map((ratio, index) =>
      index >= bottomStart ? ratio * bottomFactor : ratio,
    ) },
  }
}

/** Check storage change against surface moisture input and precipitation loss. */
function expectWaterBalance(initial: number, final: number, seaInput: number, rain: number) {
  expect(Math.abs(final - initial - seaInput + rain) / (initial + Math.abs(seaInput) + rain)).toBeLessThan(TOLERANCE)
}

describe('T21 moist aquaplanet', () => {
  it('runs prescribed wet physics without advecting or mutating the input water', () => {
    const model = createT21MoistAquaplanet({ ...OFF, advection: true, surfaceExchange: true })
    const atmosphere = withLowerLayerHumidity(model.initialState(), 0)
    const { grid, analyzeVector } = model.core.transform
    const wind = analyzeVector({ east: Float64Array.from(grid.latitudesRad.flatMap(latitude =>
      grid.longitudesRad.map(() => 8 * Math.cos(latitude)))), north: new Float64Array(grid.points) })
    const initial = { ...atmosphere, dry: { ...atmosphere.dry,
      layers: atmosphere.dry.layers.map((layer, index) => index === BOTTOM_LAYER ? { ...layer, ...wind } : layer) } }
    const initialHumidity = initial.moisture.mixingRatioKgPerKg.slice()
    const surfaceTemperatureK = new Float64Array(grid.points).fill(302)
    const result = model.stepPrescribedWetPhysics(initial, 2 * STEP_S, { surfaceTemperatureK })
    expect(result.state.dry).toEqual(initial.dry)
    expect(initial.moisture.mixingRatioKgPerKg).toEqual(initialHumidity)
    expect(result.budget.netSeaInputKgPerM2).toBeGreaterThan(0)
    expectWaterBalance(model.waterBudget(initial).waterKgPerM2, model.waterBudget(result.state).waterKgPerM2,
      result.budget.netSeaInputKgPerM2, result.budget.rainfallKgPerM2)
    expect(() => model.stepPrescribedWetPhysics(initial, 0, { surfaceTemperatureK })).toThrow('Invalid wet physics interval')
  })

  it('uses raw pressure, temperature and wind for prescribed column exchange and its mass ledger', () => {
    const model = createT21MoistAquaplanet({ ...OFF, surfaceExchange: true }, { capturePreWetState: true })
    const initial = withLowerLayerHumidity(model.initialState(), 0)
    const { points } = model.core.transform.grid
    /** Allocate a uniform Gaussian-grid field for the prescribed wet-physics inputs. */
    const field = (value: number) => new Float64Array(points).fill(value)
    const grid = { surfacePressurePa: field(90_000), layers: SIGMA_CENTERS.map(() => ({
      temperatureK: field(295), windMPerS: { east: field(3), north: field(4) },
    })) }
    grid.surfacePressurePa[0] = 85_000
    grid.layers[BOTTOM_LAYER].temperatureK[0] = 280
    grid.layers[BOTTOM_LAYER].windMPerS.north[0] = 8
    const surfaceTemperatureK = field(300)
    const result = model.stepPrescribedWetPhysics(initial, STEP_S, { surfaceTemperatureK, grid })
    expect(result.preWetState?.surfacePressurePa).toEqual(grid.surfacePressurePa)
    expect(result.preWetState?.temperatureK).toEqual(grid.layers.map(layer => layer.temperatureK))
    expect(result.preWetState?.windMPerS).toEqual(grid.layers.map(layer => layer.windMPerS))
    expect(result.budget.maximumDryMassErrorKgPerM2).toBe(0)
    const layerMass = 85_000 * (SIGMA_LAYER_WIDTH / HELD_SUAREZ_CONFIG.gravityMPerS2)
    const exchange = exchangeSurfaceMoisture({ pressurePa: SIGMA_CENTERS[BOTTOM_LAYER] * 85_000,
      temperatureK: 280, mixingRatioKgPerKg: 0, dryAirMassKgPerM2: layerMass },
    { seaSurfaceTemperatureK: 300, surfacePressurePa: 85_000, windSpeedMPerS: Math.hypot(3, 8) }, STEP_S,
    HELD_SUAREZ_CONFIG.gasConstantJPerKgK)
    expect(result.state.moisture.dryAirMassKgPerM2[BOTTOM_LAYER * points]).toBe(layerMass)
    expect(result.surfaceTransfers.waterToAtmosphereKgPerM2[0]).toBe(exchange.netWaterToAtmosphereKgPerM2)
    expect(initial.moisture.mixingRatioKgPerKg[BOTTOM_LAYER * points]).toBe(0)
    expect(() => model.stepPrescribedWetPhysics(initial, STEP_S, { surfaceTemperatureK,
      grid: { ...grid, layers: grid.layers.slice(1) } })).toThrow('Prescribed wet fields')
  })

  it('applies prescribed radiative heating after surface exchange but before condensation', () => {
    const model = createT21MoistAquaplanet({ ...OFF, surfaceExchange: true, condensation: true },
      { capturePreWetState: true, captureWetColumnTemperature: true })
    const initial = withLowerLayerHumidity(model.initialState(), 1.25)
    const { surfacePressurePa, layers } = model.core.readGrid(initial.dry)
    const { points } = model.core.transform.grid
    const surfaceTemperatureK = new Float64Array(points).fill(300)
    const boundary = { surfaceTemperatureK, grid: { surfacePressurePa, layers } }
    const reference = model.stepPrescribedWetPhysics(initial, STEP_S, boundary)
    const preRainRadiativeWarmingK = SIGMA_CENTERS.map(() => new Float64Array(points).fill(7))
    const handoffs = new Map<string, number>()
    const warmed = model.stepPrescribedWetPhysics(initial, STEP_S, { ...boundary, preRainRadiativeWarmingK,
      /** Record the lowest-layer temperature of the first column at each named handoff. */
      observeHandoff(handoff, point, column) {
        if (point === 0) handoffs.set(handoff, column[BOTTOM_LAYER].temperatureK)
      } })
    expect([...handoffs.keys()]).toEqual(['surface', 'diffusion', 'convection', 'dryAdjustment', 'condensation', 'fallout'])
    expect(handoffs.get('convection')).toBeCloseTo(handoffs.get('diffusion')! + 7, 12)
    expect(handoffs.get('fallout')).toBe(warmed.wetColumnTemperatureK?.[BOTTOM_LAYER][0])
    expect(warmed.preWetState).toEqual(reference.preWetState)
    expect(warmed.surfaceTransfers.waterToAtmosphereKgPerM2).toEqual(reference.surfaceTransfers.waterToAtmosphereKgPerM2)
    expect(warmed.budget.rainfallKgPerM2).toBeLessThan(reference.budget.rainfallKgPerM2)
    expect(warmed.budget.prescribedPreRainRadiation!.appliedHeatJPerM2).toBeGreaterThan(0)
    expect(() => model.stepPrescribedWetPhysics(initial, STEP_S, { ...boundary,
      preRainRadiativeWarmingK: preRainRadiativeWarmingK.slice(1) })).toThrow('Prescribed radiation')
  })

  it('hands the signed boundary-layer water redistribution to Kuo without adding an external source', () => {
    const withoutMixing = createT21MoistAquaplanet({ ...OFF, advection: true, surfaceExchange: true, cumulusConvection: true })
    const withMixing = createT21MoistAquaplanet({ ...OFF, advection: true, surfaceExchange: true, cumulusConvection: true,
      boundaryLayerMixing: true })
    const initial = withLowerLayerHumidity(withMixing.initialState(), 1.25)
    const initialWater = withMixing.waterBudget(initial).waterKgPerM2
    const apply = kuoConvection.diagnoseKuoConvection
    const captured: Array<[Parameters<typeof apply>[0], Parameters<typeof apply>[1]]> = []
    const convection = vi.spyOn(kuoConvection, 'diagnoseKuoConvection').mockImplementation((...args) => {
      captured.push([args[0].slice(), args[1].slice()])
      return apply(...args)
    })
    try {
      const supplyBeforeMix = withoutMixing.step(initial, STEP_S)
      const before = captured.splice(0)
      const afterMix = withMixing.step(initial, STEP_S)
      const after = captured
      expect(after).toHaveLength(withMixing.core.transform.grid.points)
      let maximumUpwardWater = 0
      for (const [point, [column, supply]] of after.entries()) {
        const [previousColumn, previousSupply] = before[point]
        let netRedistribution = 0
        for (const [layer, local] of column.entries()) {
          const redistribution = local.dryAirMassKgPerM2 * (local.mixingRatioKgPerKg - previousColumn[layer].mixingRatioKgPerKg)
          expect(supply[layer] - previousSupply[layer]).toBeCloseTo(redistribution, 13)
          if (layer < BOTTOM_LAYER) maximumUpwardWater = Math.max(maximumUpwardWater, redistribution)
          netRedistribution += redistribution
        }
        expect(netRedistribution).toBeCloseTo(0, 12)
      }
      expect(maximumUpwardWater).toBeGreaterThan(1e-6)
      expect(afterMix.budget.netSeaInputKgPerM2).toBe(supplyBeforeMix.budget.netSeaInputKgPerM2)
      expectWaterBalance(initialWater, withMixing.waterBudget(afterMix.state).waterKgPerM2,
        afterMix.budget.netSeaInputKgPerM2, afterMix.budget.rainfallKgPerM2)
    } finally {
      convection.mockRestore()
    }
  })

  it.each([false, true])('pairs wet-column temperature with adjusted vapor before spectral projection (Tetens: %s)', tetensCondensation => {
    const model = createT21MoistAquaplanet({ ...OFF, condensation: true, tetensCondensation }, { captureWetColumnTemperature: true })
    const initial = model.initialState()
    const point = model.core.transform.grid.points / 2
    const bottomStart = model.core.transform.grid.points * BOTTOM_LAYER
    initial.moisture.mixingRatioKgPerKg[bottomStart + point] *= 2
    const { state, wetColumnTemperatureK, budget } = model.step(initial, STEP_S)
    assert(wetColumnTemperatureK)
    const grid = model.core.readGrid(state.dry)
    const pressurePa = grid.layers[BOTTOM_LAYER].sigma * grid.surfacePressurePa[point]
    const vapor = state.moisture.mixingRatioKgPerKg[bottomStart + point]
    expect(budget.rainfallKgPerM2).toBeGreaterThan(0)
    /** Compute the expected saturation mixing ratio with the configured condensation law. */
    const saturation = (temperatureK: number) => {
      if (!tetensCondensation) return saturationMixingRatioKgPerKg(temperatureK, pressurePa)
      const { specificHumidity } = tetensSaturation(temperatureK, pressurePa,
        HELD_SUAREZ_CONFIG.gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
      return specificHumidity / (1 - specificHumidity)
    }
    expect(vapor).toBeCloseTo(saturation(wetColumnTemperatureK[BOTTOM_LAYER][point]), 12)
    expect(Math.abs(vapor - saturation(grid.layers[BOTTOM_LAYER].temperatureK[point]))).toBeGreaterThan(1e-6)
  })

  it.each([false, true])('preserves the FP64 wet step when dynamics is asynchronous (advection: %s)', async advection => {
    const model = createT21MoistAquaplanet({
      ...ALL_MOIST_PROCESSES, advection, surfaceSensibleHeat: true, boundaryLayerMixing: true, moistTemperatureRelaxation: true,
    })
    const { core } = model
    const initial = withLowerLayerHumidity(model.initialState(), 1.25)
    const snapshot = structuredClone(initial)
    const expected = model.step(initial, STEP_S)
    const actual = await model.stepWithDynamics(initial, {
      stepS: STEP_S,
      /** Advance the paired test state with synchronous dry dynamics. */
      step: async (state, vapor) => core.stepSemiImplicit(state, STEP_S, vapor),
      /** Advance the paired test dry state and expose its mass transfers to transport. */
      stepWithMassTransfers: async (state, vapor) => core.stepWithMassTransfers(state, STEP_S, 'semi-implicit', vapor),
    })
    expect(actual).toEqual(expected)
    expect(initial).toEqual(snapshot)
  })

  it('opts in to the moist temperature profile without changing the initial state or applying a moisture source', () => {
    const baseline = createT21MoistAquaplanet(OFF)
    const moistProfile = createT21MoistAquaplanet({ ...OFF, moistTemperatureRelaxation: true })
    const initial = baseline.initialState()
    expect(moistProfile.initialState()).toEqual(initial)
    const reference = baseline.step(initial, STEP_S)
    const wet = moistProfile.step(initial, STEP_S)
    expect(wet.budget.dryStageEnergyJPerM2).toBeLessThan(reference.budget.dryStageEnergyJPerM2)
    expect(wet.state.dry.layers[BOTTOM_LAYER].temperatureAnomalyK).not.toEqual(reference.state.dry.layers[BOTTOM_LAYER].temperatureAnomalyK)
    expectWaterBalance(baseline.waterBudget(initial).waterKgPerM2, moistProfile.waterBudget(wet.state).waterKgPerM2, 0, 0)
    expect([wet.budget.netSeaInputKgPerM2, wet.budget.rainfallKgPerM2, wet.budget.releasedHeatJPerM2]).toEqual([0, 0, 0])
  })

  it('uses the unchanged dry path and holds local vapor mass when moisture processes are off', () => {
    const model = createT21MoistAquaplanet({ ...OFF, moistDynamics: false })
    const initial = model.initialState()
    const { state, budget } = model.step(initial, STEP_S)
    expect(state.dry).toEqual(model.core.stepSemiImplicit(initial.dry, STEP_S))
    expect([budget.netSeaInputKgPerM2, budget.rainfallKgPerM2, budget.appliedHeatJPerM2]).toEqual([0, 0, 0])
    expect(state.moisture.mixingRatioKgPerKg.every((ratio, index) => Math.abs(
      ratio * state.moisture.dryAirMassKgPerM2[index]
      - initial.moisture.mixingRatioKgPerKg[index] * initial.moisture.dryAirMassKgPerM2[index],
    ) < TOLERANCE)).toBe(true)
  })

  it('applies isolated dry convective adjustment to both grid vapor and spectral heat without producing rain', () => {
    const model = createT21MoistAquaplanet({ ...OFF, dryConvectiveAdjustment: true },
      { dryForcing: {}, captureWetColumnTemperature: true, captureVaporLedger: true, captureLayerHeating: true })
    const initial = model.initialState()
    const { grid, analyze } = model.core.transform
    const dry = model.core.restState()
    const layers = dry.layers.map((layer, index) => index === BOTTOM_LAYER ? {
      ...layer, temperatureAnomalyK: analyze(new Float64Array(grid.points).fill(30)),
    } : layer)
    const start = { ...initial, dry: { ...dry, layers } }
    const { state, budget, wetColumnTemperatureK, columnHeatingK } = model.step(start, STEP_S)
    assert(budget.dryConvectiveAdjustment && budget.layerVapor && wetColumnTemperatureK && columnHeatingK?.dryAdjustment)
    const ledger = budget.dryConvectiveAdjustment
    expect(ledger.areaFraction).toBeCloseTo(1, 13)
    expect(ledger.absoluteLayerWaterChangeKgPerM2).toBeGreaterThan(0)
    expect(ledger.maximumColumnHeatRoundoffFraction).toBeLessThan(1)
    expect(ledger.maximumColumnWaterRoundoffFraction).toBeLessThan(1)
    expect(Math.abs(ledger.appliedHeatJPerM2 - ledger.projectedHeatJPerM2)).toBeLessThanOrEqual(ledger.storageRoundoffBoundJPerM2)
    expect(Math.abs(ledger.projectedHeatJPerM2)).toBeLessThan(ledger.columnHeatRoundoffAllowanceJPerM2)
    expect([budget.netSeaInputKgPerM2, budget.rainfallKgPerM2, budget.releasedHeatJPerM2]).toEqual([0, 0, 0])
    expectWaterBalance(model.waterBudget(start).waterKgPerM2, model.waterBudget(state).waterKgPerM2, 0, 0)
    const { changes, beforeKgPerM2, afterKgPerM2 } = budget.layerVapor
    for (const [index, change] of changes.dryAdjustmentKgPerM2!.entries()) {
      expect(afterKgPerM2[index] - beforeKgPerM2[index] - changes.transportKgPerM2[index]).toBeCloseTo(change, 11)
    }
    const adjustedGrid = model.core.readGrid(state.dry)
    for (const [index, temperature] of wetColumnTemperatureK.entries()) {
      expect(adjustedGrid.layers[index].temperatureK[0]).toBeCloseTo(temperature[0], 10)
    }
    expect(columnHeatingK.dryAdjustment[BOTTOM_LAYER]).toBeLessThan(0)
    expect(columnHeatingK.dryAdjustment[BOTTOM_LAYER - 1]).toBeGreaterThan(0)
  })

  it('redistributes water without a source or sink when only advection is on', () => {
    const model = createT21MoistAquaplanet({ ...OFF, advection: true })
    const initial = model.initialState()
    const { state, budget } = model.step(initial, STEP_S)
    const { moisture } = state
    expect(moisture.mixingRatioKgPerKg.some((ratio, index) => Math.abs(ratio * moisture.dryAirMassKgPerM2[index]
      - initial.moisture.mixingRatioKgPerKg[index] * initial.moisture.dryAirMassKgPerM2[index]) > 1e-7)).toBe(true)
    expectWaterBalance(model.waterBudget(initial).waterKgPerM2, model.waterBudget(state).waterKgPerM2, 0, 0)
    expect([budget.netSeaInputKgPerM2, budget.rainfallKgPerM2, budget.appliedHeatJPerM2]).toEqual([0, 0, 0])
  })

  it('evaporates at the lowest layer without rain or atmospheric heating when only sea exchange is on', () => {
    const model = createT21MoistAquaplanet({ ...OFF, surfaceExchange: true })
    const initial = withLowerLayerHumidity(model.initialState(), 0)
    const { state, budget } = model.step(initial, STEP_S)
    expect(budget.netSeaInputKgPerM2).toBeGreaterThan(0)
    expectWaterBalance(model.waterBudget(initial).waterKgPerM2, model.waterBudget(state).waterKgPerM2, budget.netSeaInputKgPerM2, 0)
    expect([budget.rainfallKgPerM2, budget.releasedHeatJPerM2, budget.appliedHeatJPerM2]).toEqual([0, 0, 0])
    expect(state.dry).toEqual(model.core.stepSemiImplicit(initial.dry, STEP_S, initial.moisture.mixingRatioKgPerKg))
  })

  it('applies sensible heat only to the lowest temperature and accounts for it without changing water', () => {
    const model = createT21MoistAquaplanet({ ...OFF, surfaceSensibleHeat: true })
    const initial = model.initialState()
    const dryOnly = createT21MoistAquaplanet(OFF).step(initial, STEP_S).state
    const { state, budget } = model.step(initial, STEP_S)
    const heat = budget.surfaceSensibleHeat
    assert(heat)
    expect(state.moisture).toEqual(dryOnly.moisture)
    expect([budget.netSeaInputKgPerM2, budget.rainfallKgPerM2, budget.releasedHeatJPerM2]).toEqual([0, 0, 0])
    expect(state.dry.surfacePressureAnomalyPa).toEqual(dryOnly.dry.surfacePressureAnomalyPa)
    expect(state.dry.layers.slice(0, BOTTOM_LAYER)).toEqual(dryOnly.dry.layers.slice(0, BOTTOM_LAYER))
    expect(state.dry.layers[BOTTOM_LAYER].vorticity).toEqual(dryOnly.dry.layers[BOTTOM_LAYER].vorticity)
    expect(state.dry.layers[BOTTOM_LAYER].divergence).toEqual(dryOnly.dry.layers[BOTTOM_LAYER].divergence)
    expect(heat.absoluteHeatJPerM2).toBeGreaterThan(0)
    expect(Math.abs(heat.projectedHeatJPerM2 - heat.netHeatJPerM2) / heat.absoluteHeatJPerM2).toBeLessThan(TOLERANCE)
    expect(Math.abs(heat.appliedHeatJPerM2 - heat.projectedHeatJPerM2)).toBeLessThan(heat.storageRoundoffBoundJPerM2)

    const { areaMean, grid } = model.core.transform
    const before = model.core.readGrid(dryOnly.dry).layers[BOTTOM_LAYER].temperatureK
    const after = model.core.readGrid(state.dry).layers[BOTTOM_LAYER].temperatureK
    const bottomMass = dryOnly.moisture.dryAirMassKgPerM2.subarray(BOTTOM_LAYER * grid.points)
    const actualHeat = areaMean(after.map((value, point) => (value - before[point]) * bottomMass[point] * HELD_SUAREZ_CONFIG.specificHeatJPerKgK))
    expect(Math.abs(actualHeat - heat.appliedHeatJPerM2) / heat.absoluteHeatJPerM2).toBeLessThan(1e-10)
  })

  it('allows sensible heat to affect condensation without blending their ledgers', () => {
    const model = createT21MoistAquaplanet({ ...ALL_MOIST_PROCESSES, surfaceSensibleHeat: true })
    const initial = withLowerLayerHumidity(model.initialState(), 1.25)
    const baseline = createT21MoistAquaplanet().step(initial, STEP_S)
    const { state, budget } = model.step(initial, STEP_S)
    expect(baseline.budget.surfaceSensibleHeat).toBeUndefined()
    expect(budget.netSeaInputKgPerM2).toBe(baseline.budget.netSeaInputKgPerM2)
    expect(budget.rainfallKgPerM2).not.toBe(baseline.budget.rainfallKgPerM2)
    expect(Math.abs(budget.projectedHeatJPerM2 / budget.releasedHeatJPerM2 - 1)).toBeLessThan(TOLERANCE)
    expectWaterBalance(model.waterBudget(initial).waterKgPerM2, model.waterBudget(state).waterKgPerM2, budget.netSeaInputKgPerM2, budget.rainfallKgPerM2)
  })

  it('redistributes heat and vapor between layers when only boundary-layer mixing is enabled', () => {
    const model = createT21MoistAquaplanet({ ...OFF, boundaryLayerMixing: true })
    const initial = model.initialState()
    const baseline = createT21MoistAquaplanet(OFF).step(initial, STEP_S).state
    const { state, budget } = model.step(initial, STEP_S)
    const mixing = budget.boundaryLayerMixing
    assert(mixing)
    expect(mixing.absoluteLayerHeatChangeJPerM2).toBeGreaterThan(0)
    expect(mixing.absoluteLayerWaterChangeKgPerM2).toBeGreaterThan(0)
    expect(mixing.absoluteColumnWaterResidualKgPerM2)
      .toBeLessThan(mixing.columnWaterRoundoffAllowanceKgPerM2 + TOLERANCE * mixing.absoluteLayerWaterChangeKgPerM2)
    expect(mixing.absoluteColumnHeatResidualJPerM2)
      .toBeLessThan(mixing.columnHeatRoundoffAllowanceJPerM2 + TOLERANCE * mixing.absoluteLayerHeatChangeJPerM2)
    expect(Math.abs(mixing.appliedHeatJPerM2 - mixing.projectedHeatJPerM2)).toBeLessThan(mixing.storageRoundoffBoundJPerM2)
    expect(Math.abs(mixing.projectedHeatJPerM2 - mixing.netHeatJPerM2) / mixing.absoluteLayerHeatChangeJPerM2).toBeLessThan(TOLERANCE)
    expect(state.moisture.dryAirMassKgPerM2).toEqual(baseline.moisture.dryAirMassKgPerM2)
    const pointCount = model.core.transform.grid.points
    const aboveBottom = (BOTTOM_LAYER - 1) * pointCount
    expect(state.moisture.mixingRatioKgPerKg.subarray(aboveBottom, aboveBottom + pointCount))
      .not.toEqual(baseline.moisture.mixingRatioKgPerKg.subarray(aboveBottom, aboveBottom + pointCount))
    expect(state.dry.layers[BOTTOM_LAYER - 1].temperatureAnomalyK).not.toEqual(baseline.dry.layers[BOTTOM_LAYER - 1].temperatureAnomalyK)
    expect(state.dry.layers.map(layer => [layer.vorticity, layer.divergence]))
      .toEqual(baseline.dry.layers.map(layer => [layer.vorticity, layer.divergence]))
    expect([budget.netSeaInputKgPerM2, budget.rainfallKgPerM2]).toEqual([0, 0])
    expectWaterBalance(model.waterBudget(initial).waterKgPerM2, model.waterBudget(state).waterKgPerM2, 0, 0)
  })

  it.each([false, true])('couples rain and spectrally applied heat with all processes enabled: %s', allEnabled => {
    const model = createT21MoistAquaplanet(allEnabled ? ALL_MOIST_PROCESSES : { ...OFF, condensation: true })
    const initial = withLowerLayerHumidity(model.initialState(), 1.25)
    const reference = model.core.stepSemiImplicit(initial.dry, STEP_S, initial.moisture.mixingRatioKgPerKg)
    const { state, budget } = model.step(initial, STEP_S)
    expect(budget.rainfallKgPerM2).toBeGreaterThan(0)
    expect(budget.releasedHeatJPerM2).toBeGreaterThan(0)
    expect(Math.abs(budget.projectedHeatJPerM2 / budget.releasedHeatJPerM2 - 1)).toBeLessThan(TOLERANCE)
    expect(Math.abs(budget.appliedHeatJPerM2 - budget.projectedHeatJPerM2)).toBeLessThan(budget.storageRoundoffBoundJPerM2)
    expect(state.dry.surfacePressureAnomalyPa).toEqual(reference.surfacePressureAnomalyPa)
    expect(state.dry.layers[BOTTOM_LAYER].temperatureAnomalyK).not.toEqual(reference.layers[BOTTOM_LAYER].temperatureAnomalyK)
    const before = model.waterBudget(initial)
    const after = model.waterBudget(state)
    expect(after.minimumMixingRatioKgPerKg).toBeGreaterThanOrEqual(0)
    expect(after.supersaturatedWaterKgPerM2).toBeLessThan(before.supersaturatedWaterKgPerM2)
    expectWaterBalance(before.waterKgPerM2, after.waterKgPerM2, budget.netSeaInputKgPerM2, budget.rainfallKgPerM2)
    if (allEnabled) {
      expect(budget.netSeaInputKgPerM2).not.toBe(0)
      const warmed = model.step(state, STEP_S).state.dry
      expect(warmed.surfacePressureAnomalyPa).not.toEqual(
        model.core.stepSemiImplicit(reference, STEP_S, state.moisture.mixingRatioKgPerKg).surfacePressureAnomalyPa)
    } else {
      expect(budget.netSeaInputKgPerM2).toBe(0)
    }
  })
})
