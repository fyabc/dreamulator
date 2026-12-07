import { expect, it } from 'vitest'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { LATENT_HEAT_J_PER_KG, tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn'
import { createT21RadiativeAquaplanet } from './radiativeAquaplanet'
import { checkRadiationStep, createRadiationProbeModel } from './radiativeAquaplanetProbe'
import { seaIceCovered, seaIceDensityKgPerM3, seawaterFreezingTemperatureK } from './seaIce'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { diagnoseStratiformCloud } from './stratiformCloud'

it('preserves the full ocean path with an empty land mask', () => {
  const control = createRadiationProbeModel('slab-ocean')
  const { points } = control.core.transform.grid
  const configured = createRadiationProbeModel('slab-ocean', false, false, false, 'warm-screen', {
    land: { mask: new Uint8Array(points), initialTemperatureK: 285, initialSoilWaterKgPerM2: 80 },
  })
  const state = control.initialState()
  expect(configured.initialState()).toEqual(state)
  expect(configured.step(state, 900)).toEqual(control.step(state, 900))
})

it('applies distinct longwave emissivities to ocean and land without changing incoming sunlight', () => {
  const { points } = createRadiationProbeModel().core.transform.grid
  const mask = Uint8Array.from({ length: points }, (_, point) => point % 2)
  const radiation = {
    orbit: { fluxAtSemimajorAxisWPerM2: 1361, orbitalPeriodS: 360 * 86_400, rotationRadPerS: HELD_SUAREZ_CONFIG.rotationRadPerS,
      eccentricity: 0, obliquityRad: 0, epochMeanAnomalyRad: 0, periapsisSolarLongitudeRad: 0, epochPrimeMeridianRightAscensionRad: 0 },
    land: { mask, initialTemperatureK: 298, initialSoilWaterKgPerM2: 0 },
    shortwave: { visibleIrradianceFraction: 0.517, visibleSurfaceAlbedo: 0.1, nearInfraredSurfaceAlbedo: 0.1, rayleighSpectralScale: 1 },
    surfaceEmissivity: 1, carbonDioxideMassFraction: 0.00061, ozoneMassFractionByLayer: new Float64Array(SIGMA_LAYER_COUNT),
    waterContinuumPerGPerCm2: 0.03,
  }
  const ocean = { depthM: 50, initialTemperatureK: 298 }
  const blackbody = createT21RadiativeAquaplanet(radiation, HELD_SUAREZ_CONFIG, ocean)
  const reflective = createT21RadiativeAquaplanet({ ...radiation, surfaceEmissivity: 0.98 }, HELD_SUAREZ_CONFIG, ocean)
  const mixed = createT21RadiativeAquaplanet({ ...radiation, surfaceEmissivity: 0.98, landSurfaceEmissivity: 1 }, HELD_SUAREZ_CONFIG, ocean)
  const initial = mixed.initialState()
  const allBlackbody = blackbody.step(initial, 900)
  const allReflective = reflective.step(initial, 900)
  const separate = mixed.step(initial, 900)
  expect(separate.fields.absorbedSolarWPerM2).toEqual(allBlackbody.fields.absorbedSolarWPerM2)
  const outgoing = separate.fields.outgoingLongwaveWPerM2
  expect(outgoing[0]).toBeLessThan(allBlackbody.fields.outgoingLongwaveWPerM2[0])
  expect(outgoing[1]).toBeGreaterThan(allReflective.fields.outgoingLongwaveWPerM2[1])
  expect(outgoing).toEqual(Float64Array.from(mask, (isLand, point) => (isLand ? allBlackbody : allReflective)
    .fields.outgoingLongwaveWPerM2[point]))
  expect(separate.budget.radiation.maximumColumnResidualWPerM2).toBeLessThanOrEqual(1e-10)
  expect(() => createT21RadiativeAquaplanet({ ...radiation, landSurfaceEmissivity: 1.1 })).toThrow(/emissivity/)
})

it('uses the configured snow reflectance only on snowy land in the shortwave solve', () => {
  const { points } = createRadiationProbeModel().core.transform.grid
  const mask = Uint8Array.from({ length: points }, (_, point) => Number(point % 3 !== 0))
  const land = { mask, initialTemperatureK: 261, initialSoilWaterKgPerM2: 0,
    initialSnowWaterKgPerM2: Float64Array.from({ length: points }, (_, point) => point % 3 === 1 ? 10 : 0) }
  const bright = createRadiationProbeModel('slab-ocean', false, false, false, 'warm-screen', { land })
  const subdued = createRadiationProbeModel('slab-ocean', false, false, false, 'warm-screen', {
    land: { ...land, snowAlbedo: { warm: 0.3, cold: 0.5 } },
  })
  const initial = bright.initialState()
  const brightStep = bright.step(initial, 900)
  const subduedStep = subdued.step(initial, 900)
  let litSnow = 0
  for (let point = 0; point < points; point++) {
    const absorbed = brightStep.fields.absorbedSolarWPerM2[point]
    const subduedAbsorbed = subduedStep.fields.absorbedSolarWPerM2[point]
    if (land.initialSnowWaterKgPerM2[point] > 0 && absorbed > 0) {
      expect(subduedAbsorbed).toBeGreaterThan(absorbed)
      litSnow++
    } else {
      expect(subduedAbsorbed).toBe(absorbed)
    }
  }
  expect(litSnow).toBeGreaterThan(0)
  expect(subduedStep.fields.outgoingLongwaveWPerM2).toEqual(brightStep.fields.outgoingLongwaveWPerM2)
})

it.each([450, 900])('exchanges energy and water with dry and wet land without running ocean physics there at %s s', async stepS => {
  const { points } = createRadiationProbeModel().core.transform.grid
  const land = { mask: Uint8Array.from({ length: points }, (_, point) => point % 4 === 0 ? 0 : 1), initialTemperatureK: 299,
    initialSoilWaterKgPerM2: Float64Array.from({ length: points }, (_, point) => point % 4 === 1 ? 0 : 250) }
  const model = createRadiationProbeModel('slab-ocean', false, false, false, 'warm-screen', { land })
  const initial = model.initialState()
  const snapshot = structuredClone(initial)
  const first = model.step(initial, stepS)
  const asyncFirst = await model.stepWithDynamics(initial, { stepS,
    /** Advance the reference dry operator for the alternate dynamics path. */
    step: async (state, vapor) => model.core.stepSemiImplicit(state, stepS, vapor),
    /** Run the reference dry operator and return the face transports. */
    stepWithMassTransfers: async (state, vapor) => model.core.stepWithMassTransfers(state, stepS, 'semi-implicit', vapor) })
  expect(initial).toEqual(snapshot)
  expect(asyncFirst).toEqual(first)
  for (const point of [1, 5, 9]) expect(first.fields.evaporationKgPerM2[point]).toBe(0)
  expect(first.fields.evaporationKgPerM2[2]).toBeGreaterThan(0)
  expect(first.state.slabTemperatureK?.[2]).toBe(initial.slabTemperatureK?.[2])
  expect(first.state.land?.temperatureK[0][2]).not.toBe(initial.land?.temperatureK[0][2])
  expect(first.state.land?.soilWaterKgPerM2[0]).toBe(initial.land?.soilWaterKgPerM2[0])
  expect(first.state.land?.temperatureK[0][0]).toBe(initial.land?.temperatureK[0][0])
  const { budget, state } = first
  if (!budget.land || !budget.ocean) throw new Error('Missing mixed-surface budgets')
  expect(budget.land.maximumLandWaterResidualKgPerM2).toBeLessThan(1e-12)
  expect(budget.land.maximumLandHeatRoundoffFraction).toBeLessThan(1)
  const waterChangeKgPerM2 = model.waterBudget(state.atmosphere).waterKgPerM2 - model.waterBudget(initial.atmosphere).waterKgPerM2
  const dryHeatChangeJPerM2 = model.core.budgets(state.atmosphere.dry).dryEnergyJPerM2 - budget.dryStageEnergyJPerM2
  const coupledHeatJPerM2 = budget.ocean.storedHeatJPerM2 + budget.land.storedHeatJPerM2 + dryHeatChangeJPerM2
    + LATENT_HEAT_J_PER_KG * waterChangeKgPerM2
  expect(Math.abs(coupledHeatJPerM2 / stepS - budget.radiation.absorbedSolarWPerM2 + budget.radiation.outgoingLongwaveWPerM2)).toBeLessThan(1e-6)
})

it.each([450, 900])('checks the synthetic mixed-surface probe with terrain, oceans and initial snow at %s s', stepS => {
  const model = createRadiationProbeModel('mixed-surface')
  let state = model.initialState()
  expect(state.land?.snowWaterKgPerM2.some(value => value > 0)).toBe(true)
  for (let step = 0; step < 3; step++) {
    const next = model.step(state, stepS)
    const ledger = checkRadiationStep(model, state, next, stepS)
    expect(ledger.land?.maximumLandHeatRoundoffFraction).toBeLessThan(1)
    expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
    state = next.state
  }
})

it.each([450, 900])('starts the native comparison at rest and samples sunlight at the start of a %s s step', stepS => {
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison')
  const initial = model.initialState()
  const { surfacePressurePa, layers } = model.core.readGrid(initial.atmosphere.dry)
  expect(surfacePressurePa.every(pressure => pressure === 100_000)).toBe(true)
  expect(layers.every(layer => layer.windMPerS.east.every(value => value === 0)
    && layer.windMPerS.north.every(value => value === 0))).toBe(true)
  expect(layers[0].temperatureK[0]).toBeCloseTo(210, 10)
  expect(layers[9].temperatureK[0]).toBeCloseTo(285.2037, 3)
  expect(model.waterBudget(initial.atmosphere).waterKgPerM2).toBe(0)
  expect(initial.slabTemperatureK?.every(temperature => temperature === 298)).toBe(true)
  expect(initial.seaIce?.thicknessM.every(thickness => thickness === 0)).toBe(true)
  const first = model.step(initial, stepS)
  const ledger = checkRadiationStep(model, initial, first, stepS)
  const pointsPerRow = model.core.transform.grid.longitudesRad.length
  const equatorialRow = 15 * pointsPerRow
  expect(first.fields.absorbedSolarWPerM2[equatorialRow + pointsPerRow / 4]).toBeLessThan(1e-9)
  expect(first.fields.absorbedSolarWPerM2[equatorialRow + pointsPerRow / 2]).toBeGreaterThan(500)
  expect(first.budget.netSeaInputKgPerM2).toBeGreaterThan(0)
  expect(first.budget.surfaceSensibleHeat?.netHeatJPerM2).toBeGreaterThan(0)
  expect(ledger.drag.maximumStressPa).toBeLessThan(1e-12)
  expect(ledger.relativeWaterResidual).toBeLessThan(1e-12)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it('uses the stock relative-humidity thresholds instead of the flat cloud sensitivity profile', () => {
  const matched = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison')
  const flat = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison', { flatCloudThreshold: true })
  expect(matched.criticalRelativeHumidityByLayer).toEqual([0.95, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.95])
  expect(flat.criticalRelativeHumidityByLayer).toEqual(Array(SIGMA_LAYER_COUNT).fill(0.8))
  const initial = matched.initialState()
  expect(flat.initialState()).toEqual(initial)
  const points = matched.core.transform.grid.points
  const layerIndex = 4
  const { layers, surfacePressurePa } = matched.core.readGrid(initial.atmosphere.dry)
  const layer = layers[layerIndex]
  const mixingRatioKgPerKg = initial.atmosphere.moisture.mixingRatioKgPerKg.slice()
  for (let point = 0; point < points; point++) {
    const { specificHumidity } = tetensSaturation(layer.temperatureK[point], layer.sigma * surfacePressurePa[point],
      matched.dryConfig.gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
    const humidity = 0.83 * specificHumidity
    mixingRatioKgPerKg[layerIndex * points + point] = humidity / (1 - humidity)
  }
  const state = { ...initial, atmosphere: { ...initial.atmosphere,
    moisture: { ...initial.atmosphere.moisture, mixingRatioKgPerKg } } }
  const stockStep = matched.step(state, 900)
  const flatStep = flat.step(state, 900)
  expect(stockStep.fields.layerCloudFraction?.[layerIndex].every(value => value === 0)).toBe(true)
  expect(flatStep.fields.layerCloudFraction?.[layerIndex].some(value => value > 0)).toBe(true)
})

it('uses the same initial state when disabling only precipitation evaporation', () => {
  const baseline = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison')
  const ablation = createRadiationProbeModel('cumulus-convection', true, true, false, 'native-comparison')
  const initial = baseline.initialState()
  expect(ablation.initialState()).toEqual(initial)
  expect(baseline.step(initial, 900).fields.evaporatedPrecipitationKgPerM2).toBeDefined()
  expect(ablation.step(initial, 900).fields.evaporatedPrecipitationKgPerM2).toBeUndefined()
})

it('changes vapor redistribution without opening the coupled budget with bounded vertical reconstruction', () => {
  const control = createRadiationProbeModel('cumulus-convection', true, true, true)
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen',
    { reconstructVerticalVapor: true, captureVaporLedger: true })
  const initial = control.initialState()
  expect(model.initialState()).toEqual(initial)
  const result = model.step(initial, 900)
  expect(result.state.atmosphere.moisture.mixingRatioKgPerKg)
    .not.toEqual(control.step(initial, 900).state.atmosphere.moisture.mixingRatioKgPerKg)
  const ledger = checkRadiationStep(model, initial, result, 900)
  expect(ledger.relativeWaterResidual).toBeLessThan(1e-12)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it('returns mixed wind energy to heat before applying the bottom stress', () => {
  const control = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison')
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison', { verticalMomentumMixing: true })
  const initial = model.initialState()
  const bottomIndex = initial.atmosphere.dry.layers.length - 1
  const bottom = initial.atmosphere.dry.layers[bottomIndex]
  bottom.vorticity.real[1] = 1.1e-5
  const result = model.step(initial, 900)
  const ledger = checkRadiationStep(model, initial, result, 900)
  expect(ledger.verticalMix?.kineticLossJPerM2).toBeGreaterThan(0)
  expect(ledger.verticalMix?.appliedHeatJPerM2).toBeGreaterThan(0)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
  const baseline = control.step(initial, 900)
  expect(result.state.atmosphere.dry.layers[bottomIndex - 1].vorticity)
    .not.toEqual(baseline.state.atmosphere.dry.layers[bottomIndex - 1].vorticity)
  expect(result.state.atmosphere.moisture).toEqual(baseline.state.atmosphere.moisture)
})

it('does not activate shallow convection just because the dry cold start gets surface vapor', () => {
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison', { shallowConvection: true })
  const initial = model.initialState()
  const result = model.step(initial, 900)
  expect(result.budget.netSeaInputKgPerM2).toBeGreaterThan(0)
  expect(checkRadiationStep(model, initial, result, 900).shallowConvection?.areaFraction).toBe(0)
})

it('records shallow redistribution separately from rain and other column heating', async () => {
  const options = { shallowConvection: true, captureVaporLedger: true, captureLayerHeating: true }
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison', options)
  const control = createRadiationProbeModel('cumulus-convection', true, true, true, 'native-comparison')
  const initial = model.initialState()
  const { grid, analyze } = model.core.transform
  const { moisture } = initial.atmosphere
  const { referenceTemperatureK, gasConstantJPerKgK, radiusM } = HELD_SUAREZ_CONFIG
  const temperatures = [210, 219, 232, 245, 256, 266, 274, 282, 289, 295]
  const dry = { ...initial.atmosphere.dry, layers: initial.atmosphere.dry.layers.map((layer, level) => ({ ...layer,
    temperatureAnomalyK: analyze(new Float64Array(grid.points).fill(temperatures[level] - referenceTemperatureK)),
  })) }
  const sampled = model.core.readGrid(dry)
  const bottomLevel = dry.layers.length - 1
  const latitude = grid.latitudeSines.length / 2
  const west = latitude * grid.longitudesRad.length
  const bottomWest = bottomLevel * grid.points + west
  const upperWest = bottomWest - grid.points
  for (const [level, layer] of sampled.layers.entries()) {
    for (let point = 0; point < grid.points; point++) {
      const { specificHumidity } = tetensSaturation(layer.temperatureK[point], layer.sigma * sampled.surfacePressurePa[point],
        gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
      const humidity = specificHumidity * (level === bottomLevel ? 0.98 : 0.8)
      moisture.mixingRatioKgPerKg[level * grid.points + point] = humidity / (1 - humidity)
    }
  }
  moisture.mixingRatioKgPerKg[bottomWest] *= 0.15
  const cells = moisture.mixingRatioKgPerKg.length
  const transfers = { eastKg: new Float64Array(cells), southKg: new Float64Array(cells), downKg: new Float64Array(cells) }
  const movedKg = 80 * 2 * Math.PI * radiusM ** 2 * grid.latitudeWeights[latitude] / grid.longitudesRad.length
  transfers.eastKg[bottomWest] = movedKg
  transfers.eastKg[upperWest] = -movedKg
  transfers.downKg[upperWest] = movedKg
  transfers.downKg[upperWest + 1] = -movedKg
  const dynamics = { stepS: 900,
    /** Hold the supplied dry state fixed for a controlled physics step. */
    step: async () => dry,
    /** Return the prescribed dry state and transfers instead of integrating dynamics. */
    stepWithMassTransfers: async () => ({ state: dry, transfers }) }
  const prepared = { ...initial, atmosphere: { ...initial.atmosphere, dry, moisture } }
  const result = await model.stepWithDynamics(prepared, dynamics)
  const baseline = await control.stepWithDynamics(prepared, dynamics)
  const ledger = checkRadiationStep(model, prepared, result, 900)
  expect(ledger.shallowConvection?.areaFraction).toBeGreaterThan(0)
  expect(ledger.shallowConvection?.absoluteLayerHeatChangeJPerM2).toBeGreaterThan(0)
  expect(ledger.shallowConvection?.absoluteLayerWaterChangeKgPerM2).toBeGreaterThan(0)
  expect(result.budget.convectiveRainfallKgPerM2).toBe(baseline.budget.convectiveRainfallKgPerM2)
  expect(result.state.atmosphere.moisture).not.toEqual(baseline.state.atmosphere.moisture)
  const vapor = result.budget.layerVapor
  const shallow = vapor?.changes.shallowConvectionKgPerM2
  if (!vapor || !shallow || !result.layerHeatingK?.shallowConvection) throw new Error('Missing shallow profiles')
  expect(shallow.reduce((sum, value) => sum + value, 0)).toBeCloseTo(0, 12)
  expect(shallow.some(value => value < 0)).toBe(true)
  expect(result.layerHeatingK.shallowConvection.some(value => value < 0)).toBe(true)
  for (const [layer, value] of vapor.afterKgPerM2.entries()) {
    const change = Object.values(vapor.changes).reduce((sum, term) => sum + term[layer], 0)
    expect(value - vapor.beforeKgPerM2[layer]).toBeCloseTo(change, 12)
  }
})

it('couples open water and growing bare ice without opening the heat or atmospheric water budget', () => {
  const model = createRadiationProbeModel('cold-sea-ice')
  const initial = model.initialState()
  const reference = structuredClone(initial)
  const noIce = structuredClone(initial)
  noIce.seaIce?.thicknessM.fill(0)
  noIce.seaIce?.concentration.fill(0)
  noIce.seaIce?.skinTemperatureK.fill(seawaterFreezingTemperatureK)
  const cold = model.step(initial, 900)
  const open = model.step(noIce, 900)
  const ledger = checkRadiationStep(model, initial, cold, 900)
  expect(initial).toEqual(reference)
  expect(cold.budget.radiation.absorbedSolarWPerM2).toBeLessThan(open.budget.radiation.absorbedSolarWPerM2)
  expect(ledger.relativeWaterResidual).toBeLessThan(1e-12)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
  const before = initial.seaIce!
  const after = cold.state.seaIce!
  const iceVapor = cold.fields.iceVaporToAtmosphereKgPerM2!
  const phaseWater = after.thicknessM.map((value, point) => seaIceDensityKgPerM3 * (value - before.thicknessM[point]) + iceVapor[point])
  expect(cold.budget.ocean?.frozenWaterKgPerM2).toBeCloseTo(model.core.transform.areaMean(phaseWater), 12)
  expect(ledger.ocean?.maximumIceWaterRoundoffFraction).toBeLessThanOrEqual(1)
  expect(after.thicknessM.some((value, point) => before.thicknessM[point] === 0 && value > 0)).toBe(true)
  expect(after.skinTemperatureK.some((value, point) => seaIceCovered(before.thicknessM[point])
    && value < seawaterFreezingTemperatureK)).toBe(true)
  expect(iceVapor.some(value => value > 0)).toBe(true)
  expect(iceVapor.some(value => value < 0)).toBe(true)
  expect(iceVapor.every((value, point) => seaIceCovered(before.thicknessM[point])
    ? value === cold.fields.evaporationKgPerM2[point] : value === 0)).toBe(true)
})

it('changes air-sea optics and vapor exchange without removing thermodynamic ice', () => {
  const model = createRadiationProbeModel('cold-sea-ice')
  const covered = model.initialState()
  const sparseIce = structuredClone(covered)
  sparseIce.seaIce!.concentration.fill(0)
  const open = model.step(sparseIce, 900)
  const iced = model.step(covered, 900)
  const ledger = checkRadiationStep(model, sparseIce, open, 900)
  expect(open.budget.radiation.absorbedSolarWPerM2).toBeGreaterThan(iced.budget.radiation.absorbedSolarWPerM2)
  expect(open.fields.iceVaporToAtmosphereKgPerM2?.every(value => value === 0)).toBe(true)
  expect(open.state.seaIce!.thicknessM.some((depth, point) => depth >= 0.1 && open.state.seaIce!.concentration[point] < 0.5)).toBe(true)
  expect(ledger.relativeWaterResidual).toBeLessThan(1e-12)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it.each([450, 900])('accumulates atmospheric snowfall on sea ice and closes the coupled budget at %s s', stepS => {
  const model = createRadiationProbeModel('cold-sea-ice', false, true)
  const initial = model.initialState()
  const cold = model.step(initial, stepS)
  const ledger = checkRadiationStep(model, initial, cold, stepS)
  const { rainfallKgPerM2, liquidRainfallKgPerM2, snowfallKgPerM2 } = cold.fields
  expect(ledger.snowfallKgPerM2).toBeGreaterThan(0)
  expect(cold.state.seaIce?.snowWaterKgPerM2.some(value => value > 0)).toBe(true)
  expect(snowfallKgPerM2?.every((value, point) => Math.abs(value + liquidRainfallKgPerM2![point] - rainfallKgPerM2[point]) < 1e-13)).toBe(true)
  expect(ledger.ocean?.maximumSnowWaterRoundoffFraction).toBeLessThanOrEqual(1)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it.each([450, 900])('balances thick-ice melt now and consumes the remaining basal cooling next step at %s s', stepS => {
  const model = createRadiationProbeModel('cold-sea-ice', false, true)
  const initial = model.initialState()
  const donor = initial.seaIce!.thicknessM.findIndex(seaIceCovered)
  initial.seaIce!.thicknessM[donor] = 9.02
  const capped = model.step(initial, stepS)
  const first = checkRadiationStep(model, initial, capped, stepS).ocean!
  expect(capped.state.seaIce!.thicknessM[donor]).toBe(9)
  expect(first.capMeltJPerM2).toBeGreaterThan(0)
  expect(first.capMeltJPerM2).toBeCloseTo(first.capCoolingJPerM2!, 10)
  expect(first.pendingBasalCoolingJPerM2).toBeGreaterThan(0)
  expect(first.appliedBasalCoolingJPerM2).toBe(0)
  const next = model.step(capped.state, stepS)
  const second = checkRadiationStep(model, capped.state, next, stepS).ocean!
  expect(second.appliedBasalCoolingJPerM2).toBe(first.pendingBasalCoolingJPerM2)
  expect(second.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
  expect(initial.seaIce!.thicknessM[donor]).toBe(9.02)
})

it('keeps sea ice snow in the heat and water budget without a separate shortwave brightening', () => {
  const model = createRadiationProbeModel('cold-sea-ice', false, true)
  const bare = model.initialState()
  const snowy = structuredClone(bare)
  const ice = snowy.seaIce!
  for (const [point, thicknessM] of ice.thicknessM.entries()) {
    if (seaIceCovered(thicknessM)) ice.snowWaterKgPerM2[point] = 2
  }
  expect(ice.snowWaterKgPerM2.some(Boolean)).toBe(true)
  const bareStep = model.step(bare, 900)
  const snowyStep = model.step(snowy, 900)
  expect(snowyStep.fields.absorbedSolarWPerM2).toEqual(bareStep.fields.absorbedSolarWPerM2)
  expect(snowyStep.state.seaIce?.skinTemperatureK).not.toEqual(bareStep.state.seaIce?.skinTemperatureK)
  expect(checkRadiationStep(model, snowy, snowyStep, 900).ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it('generates convective rain without opening the coupled water or energy budget', () => {
  const model = createRadiationProbeModel('cumulus-convection')
  const initial = model.initialState()
  const stepS = 900
  const result = model.step(initial, stepS)
  const ledger = checkRadiationStep(model, initial, result, stepS)
  expect(ledger.convectiveRainfallKgPerM2).toBeGreaterThan(0)
  const { areaMean } = model.core.transform
  const { fields } = result
  expect(areaMean(fields.rainfallKgPerM2)).toBe(result.budget.rainfallKgPerM2)
  expect(areaMean(fields.convectiveRainfallKgPerM2 ?? new Float64Array())).toBe(ledger.convectiveRainfallKgPerM2)
  expect(areaMean(fields.topNetWPerM2)).toBeCloseTo(ledger.absorbedSolarWPerM2 - ledger.outgoingLongwaveWPerM2, 12)
  expect(result.budget.rainfallKgPerM2).toBeGreaterThanOrEqual(ledger.convectiveRainfallKgPerM2 ?? Infinity)
  expect(ledger.relativeWaterResidual).toBeLessThan(1e-12)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it('changes only shortwave on the first step when cloud optics are matched', () => {
  const control = createRadiationProbeModel('cumulus-convection', true, true, true)
  const fitted = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', {
    cloudOpticsFit: { visibleBackscatter: 0.08, nearInfraredBackscatter: 0.07, nearInfraredAbsorption: 0.005 },
  })
  const initial = control.initialState()
  expect(fitted.initialState()).toEqual(initial)
  const baseline = control.step(initial, 900)
  const matched = fitted.step(initial, 900)
  const ledger = checkRadiationStep(fitted, initial, matched, 900)
  expect(matched.fields.layerCloudFraction).toEqual(baseline.fields.layerCloudFraction)
  expect(matched.fields.rainfallKgPerM2).toEqual(baseline.fields.rainfallKgPerM2)
  expect(matched.fields.outgoingLongwaveWPerM2).toEqual(baseline.fields.outgoingLongwaveWPerM2)
  expect(ledger.absorbedSolarWPerM2).toBeLessThan(checkRadiationStep(control, initial, baseline, 900).absorbedSolarWPerM2)
  expect(ledger.relativeWaterResidual).toBeLessThan(1e-12)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it.each([450, 900])('returns part of the convective rain to the air without changing the water or heat budget at %s s', stepS => {
  const model = createRadiationProbeModel('cumulus-convection', true, true, true)
  const initial = model.initialState()
  const result = model.step(initial, stepS)
  const control = createRadiationProbeModel('cumulus-convection', true, true).step(initial, stepS)
  const ledger = checkRadiationStep(model, initial, result, stepS)
  expect(ledger.evaporatedPrecipitationKgPerM2).toBeGreaterThan(0)
  expect(control.budget.rainfallKgPerM2 - result.budget.rainfallKgPerM2).toBeCloseTo(ledger.evaporatedPrecipitationKgPerM2!, 12)
  expect(result.budget.convectiveRainfallKgPerM2).toBeLessThan(control.budget.convectiveRainfallKgPerM2!)
  expect(ledger.relativeWaterResidual).toBeLessThan(1e-12)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it.each([450, 900])('closes the vapor ledger in every sigma layer without affecting the %s s step', stepS => {
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', { captureVaporLedger: true })
  const control = createRadiationProbeModel('cumulus-convection', true, true, true)
  const initial = model.initialState()
  const result = model.step(initial, stepS)
  const baseline = control.step(initial, stepS)
  const { layerVapor, ...otherBudget } = result.budget
  expect({ ...result, budget: otherBudget }).toEqual(baseline)
  if (!layerVapor) throw new Error('Expected vapor ledger')
  const { afterKgPerM2, beforeKgPerM2, changes } = layerVapor
  for (const [layer, before] of beforeKgPerM2.entries()) {
    const attributed = Object.values(changes).reduce((sum, term) => sum + term[layer], 0)
    expect(afterKgPerM2[layer] - before).toBeCloseTo(attributed, 11)
  }
  /** Sum the tested diagnostic increments over the field. */
  const total = (field: Float64Array) => field.reduce((sum, value) => sum + value, 0)
  expect(total(changes.transportKgPerM2)).toBeCloseTo(0, 11)
  expect(total(changes.mixingKgPerM2)).toBeCloseTo(0, 11)
  expect(changes.transportKgPerM2.some(value => Math.abs(value) > 1e-9)).toBe(true)
  expect(changes.surfaceExchangeKgPerM2.slice(0, -1).every(value => value === 0)).toBe(true)
  expect(total(changes.surfaceExchangeKgPerM2)).toBe(result.budget.netSeaInputKgPerM2)
  expect(total(changes.convectionKgPerM2)).toBeLessThan(0)
  expect(changes.gridCondensationKgPerM2.every(value => value <= 0)).toBe(true)
  expect(total(changes.precipitationEvaporationKgPerM2)).toBeGreaterThan(0)
  expect(total(changes.precipitationEvaporationKgPerM2)).toBeCloseTo(result.budget.evaporatedPrecipitationKgPerM2!, 11)
})

it('captures the post-fallout inputs to cloud diagnosis without changing the model step', () => {
  const baseline = createRadiationProbeModel('cumulus-convection', true, true, true)
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', { captureCloudStage: true })
  const initial = model.initialState()
  const { cloudStage, ...result } = model.step(initial, 900)
  expect(result).toEqual(baseline.step(initial, 900))
  if (!cloudStage || !result.fields.layerCloudFraction) throw new Error('Missing cloud stage')
  const point = cloudStage.convectiveRainfallKgPerM2.findIndex(rainfall => rainfall > 0)
  expect(point).toBeGreaterThanOrEqual(0)
  const layerCount = cloudStage.layerTemperatureK.length
  const expected = diagnoseStratiformCloud({
    interfacePressurePa: Float64Array.from({ length: layerCount + 1 }, (_, level) => cloudStage.surfacePressurePa[point] * level / layerCount),
    layerTemperatureK: Float64Array.from(cloudStage.layerTemperatureK, field => field[point]),
    waterVaporMassFraction: Float64Array.from(cloudStage.layerSpecificHumidityKgPerKg, field => field[point]),
    criticalRelativeHumidity: new Float64Array(layerCount).fill(0.8),
    gravityMPerS2: HELD_SUAREZ_CONFIG.gravityMPerS2, dryAirGasConstantJPerKgK: HELD_SUAREZ_CONFIG.gasConstantJPerKgK,
    convection: { topLayer: cloudStage.convectionTopLayer[point], baseLayer: cloudStage.convectionBaseLayer[point],
      surfaceRainfallKgPerM2: cloudStage.convectiveRainfallKgPerM2[point], stepS: 900 },
  })
  expect(Float64Array.from(result.fields.layerCloudFraction, field => field[point])).toEqual(expected.layerCloudFraction)
})

it('isolates the pre-wet radiative temperature and vapor from the same-step cloud diagnosis', () => {
  const control = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', { captureCloudStage: true })
  const treatment = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', {
    captureCloudStage: true, radiationPreWetThermodynamics: true,
  })
  const initial = control.initialState()
  const stepS = 900
  const reference = control.step(initial, stepS)
  const changed = treatment.step(initial, stepS)
  expect(changed.cloudStage).toEqual(reference.cloudStage)
  expect(changed.fields.layerCloudFraction).toEqual(reference.fields.layerCloudFraction)
  expect(changed.state.atmosphere.moisture).toEqual(reference.state.atmosphere.moisture)
  expect(changed.budget.rainfallKgPerM2).toBe(reference.budget.rainfallKgPerM2)
  expect(changed.fields.outgoingLongwaveWPerM2).not.toEqual(reference.fields.outgoingLongwaveWPerM2)
  expect(changed.fields.absorbedSolarWPerM2).not.toEqual(reference.fields.absorbedSolarWPerM2)
  checkRadiationStep(control, initial, reference, stepS)
  checkRadiationStep(treatment, initial, changed, stepS)
})

it('uses prior clouds and hands the same radiative heating to precipitation and the energy ledger', async () => {
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', {
    stockRadiationOrder: true, captureLayerHeating: true, captureCloudStage: true,
  })
  const initial = model.initialState()
  const history = structuredClone(initial.radiationCloudHistory!)
  expect(history.layerFraction.every(layer => layer.every(value => value === 0))).toBe(true)
  const stepS = 900
  const clear = model.step(initial, stepS)
  const seeded = structuredClone(initial)
  seeded.radiationCloudHistory!.layerFraction[4].fill(0.8)
  seeded.radiationCloudHistory!.liquidMassFraction[4].fill(0.0002)
  const cloudy = model.step(seeded, stepS)
  expect(cloudy.fields.outgoingLongwaveWPerM2).not.toEqual(clear.fields.outgoingLongwaveWPerM2)
  expect(cloudy.fields.rainfallKgPerM2).not.toEqual(clear.fields.rainfallKgPerM2)
  expect(clear.fields.radiationLayerCloudFraction).toEqual(history.layerFraction)
  expect(cloudy.fields.radiationLayerCloudFraction).toEqual(seeded.radiationCloudHistory!.layerFraction)
  expect(clear.state.radiationCloudHistory!.layerFraction).toEqual(clear.fields.layerCloudFraction)
  expect(clear.state.radiationCloudHistory!.layerFraction.some(layer => layer.some(value => value > 0))).toBe(true)
  expect(initial.radiationCloudHistory).toEqual(history)
  expect(() => model.step({ ...initial, radiationCloudHistory: undefined }, stepS)).toThrow('Cloud history')
  checkRadiationStep(model, initial, clear, stepS)
  checkRadiationStep(model, seeded, cloudy, stepS)

  const { core } = model
  const afterDynamics = core.readGrid(core.stepSemiImplicit(initial.atmosphere.dry, stepS, initial.atmosphere.moisture.mixingRatioKgPerKg))
  const { areaMean } = core.transform
  const { surfaceSensible, mixing, convection, gridCondensation, precipitationFallout, shortwave, longwave } = clear.layerHeatingK!
  for (const [level, dry] of afterDynamics.layers.entries()) {
    const columnChange = areaMean(clear.cloudStage!.layerTemperatureK[level].map((value, point) => value - dry.temperatureK[point]))
    expect(columnChange).toBeCloseTo(surfaceSensible[level] + mixing[level] + convection[level]
      + gridCondensation[level] + precipitationFallout[level] + shortwave[level] + longwave[level], 11)
  }
  const asyncStep = await model.stepWithDynamics(initial, {
    stepS,
    /** Reuse the same dry step through the asynchronous dynamics interface. */
    step: async (state, vapor) => core.stepSemiImplicit(state, stepS, vapor),
    /** Reuse the same dry step with conservative transfers exposed to the moist integrator. */
    stepWithMassTransfers: async (state, vapor) => core.stepWithMassTransfers(state, stepS, 'semi-implicit', vapor),
  })
  expect(asyncStep).toEqual(clear)
}, 20_000)

it('computes stock radiative rates from the adiabatic predictor using its moist heat capacity', () => {
  const model = createRadiationProbeModel('cumulus-convection', false, false, false, 'warm-screen', { stockRadiationOrder: true })
  const before = model.initialState()
  const grid = model.core.readGrid(before.atmosphere.dry)
  const { points } = model.core.transform.grid
  const q = 0.025
  const physicalSpanS = 1_800
  const stepS = 900
  const predictor = {
    adiabaticGrid: { surfacePressurePa: grid.surfacePressurePa.map(value => 0.96 * value),
      layers: grid.layers.map(layer => ({ ...layer, temperatureK: layer.temperatureK.map(value => value + 8) })) },
    specificHumidityKgPerKg: grid.layers.map(() => new Float64Array(points).fill(q)),
    clock: { spectralSpanS: 1_795.14, physicalSpanS, filterHistory: true },
  }
  const result = model.prepareStockRadiation(before, stepS, predictor)
  const start = model.prepareStockRadiation(before, stepS, { ...predictor, adiabaticGrid: grid })
  const point = 370
  const level = SIGMA_LAYER_COUNT - 1
  const moistHeatCapacity = (1 - q) * model.dryConfig.specificHeatJPerKgK + q * 1870
  const layerMass = predictor.adiabaticGrid.surfacePressurePa[point] / (SIGMA_LAYER_COUNT * model.dryConfig.gravityMPerS2)
  const { shortwave, longwave } = result.columns[point]
  const heating = shortwave.layerHeatingWPerM2[level] + longwave.layerHeatingWPerM2[level]
  expect(result.temperatureKPerS[level][point] * layerMass * moistHeatCapacity).toBeCloseTo(heating, 12)
  expect(result.columnWarmingK[level][point]).toBeCloseTo(physicalSpanS * heating / (layerMass * moistHeatCapacity), 12)
  expect(result.columns[point].longwave.outgoingAtTopWPerM2).not.toBe(start.columns[point].longwave.outgoingAtTopWPerM2)
})

it('closes the area-mean column and radiation heating profiles without changing the step', () => {
  const baseline = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', { captureCloudStage: true })
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen',
    { captureCloudStage: true, captureLayerHeating: true })
  const initial = model.initialState()
  const stepS = 900
  const { layerHeatingK, ...result } = model.step(initial, stepS)
  expect(result).toEqual(baseline.step(initial, stepS))
  if (!layerHeatingK || !result.cloudStage) throw new Error('Missing layer heating and column temperatures')
  const afterDynamics = model.core.readGrid(model.core.stepSemiImplicit(initial.atmosphere.dry, stepS,
    initial.atmosphere.moisture.mixingRatioKgPerKg))
  const exit = model.core.readGrid(result.state.atmosphere.dry)
  const { areaMean } = model.core.transform
  const { surfaceSensible, mixing, convection, gridCondensation, precipitationFallout, shortwave, longwave } = layerHeatingK
  for (const [level, dry] of afterDynamics.layers.entries()) {
    const columnChange = areaMean(result.cloudStage.layerTemperatureK[level].map((value, point) => value - dry.temperatureK[point]))
    expect(columnChange).toBeCloseTo(surfaceSensible[level] + mixing[level] + convection[level]
      + gridCondensation[level] + precipitationFallout[level], 11)
    const radiativeChange = areaMean(exit.layers[level].temperatureK.map((value, point) =>
      value - result.cloudStage!.projectedLayerTemperatureK[level][point]))
    expect(radiativeChange).toBeCloseTo(shortwave[level] + longwave[level], 11)
  }
  expect(convection.some(value => value > 0)).toBe(true)
  expect(shortwave.some(value => value > 0)).toBe(true)
})

it('applies the same heating and boundary budget with synchronous or asynchronous FP64 dynamics', async () => {
  const model = createRadiationProbeModel()
  const initial = model.initialState()
  const snapshot = structuredClone(initial)
  const stepS = 900
  const expected = model.step(initial, stepS)
  const actual = await model.stepWithDynamics(initial, {
    stepS,
    /** Advance the test model's unaccelerated dry core through the alternate interface. */
    step: async (state, vapor) => model.core.stepSemiImplicit(state, stepS, vapor),
    /** Advance the test dry core and expose the mass transfers for the coupled comparison. */
    stepWithMassTransfers: async (state, vapor) => model.core.stepWithMassTransfers(state, stepS, 'semi-implicit', vapor),
  })
  expect(actual).toEqual(expected)
  expect(initial).toEqual(snapshot)
  const { relativeEnergyResidual, absorbedSolarWPerM2, outgoingLongwaveWPerM2 } = checkRadiationStep(model, initial, actual, stepS)
  expect(relativeEnergyResidual).toBeLessThan(1e-12)
  expect(absorbedSolarWPerM2).toBeGreaterThan(0)
  expect(outgoingLongwaveWPerM2).toBeGreaterThan(0)
})

it('advances the slab with the local net heat and uses its changed temperature on the next step', () => {
  const model = createRadiationProbeModel('slab-ocean')
  const initial = model.initialState()
  const retained = structuredClone(initial)
  const stepS = 900
  const first = model.step(initial, stepS)
  const ledger = checkRadiationStep(model, initial, first, stepS)
  expect(ledger.ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
  expect(ledger.drag.kineticLossJPerM2).toBeGreaterThan(0)
  expect(first.state.atmosphere.previousSurfaceStressPa?.some(value => value > 0.02)).toBe(true)
  expect(first.state.slabTemperatureK?.some(value => value < 290)).toBe(true)
  expect(first.state.slabTemperatureK?.some(value => value > 290)).toBe(true)
  expect(initial).toEqual(retained)
  const second = model.step(first.state, stepS)
  expect(model.step(structuredClone(first.state), stepS)).toEqual(second)
  checkRadiationStep(model, first.state, second, stepS)
  const unchangedOcean = model.step({ ...first.state, slabTemperatureK: initial.slabTemperatureK }, stepS)
  expect(second.budget.radiation.outgoingLongwaveWPerM2).not.toBe(unchangedOcean.budget.radiation.outgoingLongwaveWPerM2)
  expect(second.budget.netSeaInputKgPerM2).not.toBe(unchangedOcean.budget.netSeaInputKgPerM2)
  expect(() => model.step({ ...first.state, slabTemperatureK: new Float64Array(1) }, stepS)).toThrow(RangeError)
})

it('couples prescribed cloud longwave transfer to the slab without changing the clear shortwave flux', () => {
  const model = createRadiationProbeModel('cloud-longwave')
  const initial = model.initialState()
  const stepS = 900
  const clear = createRadiationProbeModel('slab-ocean').step(initial, stepS)
  const cloudy = model.step(initial, stepS)
  const cloudyRadiation = cloudy.budget.radiation
  const clearRadiation = clear.budget.radiation
  expect(cloudyRadiation.outgoingLongwaveWPerM2).toBeLessThan(clearRadiation.outgoingLongwaveWPerM2)
  expect(cloudyRadiation.surfaceRadiativeHeatJPerM2).toBeGreaterThan(clearRadiation.surfaceRadiativeHeatJPerM2)
  expect(cloudyRadiation.absorbedSolarWPerM2).toBe(clearRadiation.absorbedSolarWPerM2)
  expect(checkRadiationStep(model, initial, cloudy, stepS).ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it('couples reflected and absorbed cloud shortwave to the same ocean and atmosphere ledger', () => {
  const model = createRadiationProbeModel('cloud-radiation')
  const initial = model.initialState()
  const stepS = 900
  const thermalOnly = createRadiationProbeModel('cloud-longwave').step(initial, stepS)
  const coupled = model.step(initial, stepS)
  const radiation = coupled.budget.radiation
  expect(radiation.outgoingLongwaveWPerM2).toBe(thermalOnly.budget.radiation.outgoingLongwaveWPerM2)
  expect(radiation.absorbedSolarWPerM2).toBeLessThan(thermalOnly.budget.radiation.absorbedSolarWPerM2)
  expect(radiation.surfaceRadiativeHeatJPerM2).toBeLessThan(thermalOnly.budget.radiation.surfaceRadiativeHeatJPerM2)
  expect(checkRadiationStep(model, initial, coupled, stepS).ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})

it('diagnoses moist-column cloud radiation without adding or removing water independently of rain', () => {
  const model = createRadiationProbeModel('stratiform-cloud')
  const initial = model.initialState()
  const stepS = 900
  const clear = createRadiationProbeModel('slab-ocean').step(initial, stepS)
  const diagnosed = model.step(initial, stepS)
  expect(diagnosed.budget.radiation.meanCloudCover).toBeGreaterThan(0)
  expect(diagnosed.budget.radiation.absorbedSolarWPerM2).toBeLessThan(clear.budget.radiation.absorbedSolarWPerM2)
  expect(diagnosed.budget.rainfallKgPerM2).toBe(clear.budget.rainfallKgPerM2)
  expect(diagnosed.state.atmosphere.moisture).toEqual(clear.state.atmosphere.moisture)
  expect(checkRadiationStep(model, initial, diagnosed, stepS).ocean?.coupledHeatResidualWPerM2).toBeLessThan(1e-6)
})
