import { expect, it } from 'vitest'
import { snowFusionHeatJPerKg } from './precipitationPhase'
import { advanceSeaIceConcentration, seaIceAlbedo, seaIceAtmosphereCovered, seaIceCapExchange, seaIceCovered,
  seawaterFreezingTemperatureK as freezingK, stepSeaIce } from './seaIce'

const capacity = 1030 * 4180 * 50
const fusionHeat = 920 * 328_000
const skinCapacity = 0.1 * 920 * 2070
const stepS = 900

/** Compare diagnosed stored heat with the expected value within the reported rounding bound. */
function checkStorage(result: ReturnType<typeof stepSeaIce>, expectedHeat: number) {
  expect(Math.abs(result.storedHeatJPerM2 - expectedHeat)).toBeLessThanOrEqual(result.storageRoundoffBoundJPerM2)
}

it('grows coverage with new ice, decreases it during thinning, and resets it on melt-out', () => {
  expect(advanceSeaIceConcentration(0, 0, 0.05)).toBeCloseTo(0.1, 15)
  expect(advanceSeaIceConcentration(0.2, 1, 1.75)).toBe(1)
  expect(advanceSeaIceConcentration(0.4, 0.2, 0.2)).toBe(0.4)
  expect(advanceSeaIceConcentration(0.6, 0.2, 0.05)).toBeCloseTo(0.375, 15)
  expect(advanceSeaIceConcentration(0.6, 0.2, 0)).toBe(0)
  expect(seaIceAtmosphereCovered(0.5)).toBe(true)
  expect(seaIceAtmosphereCovered(0.5 - Number.EPSILON)).toBe(false)
})

it('uses concentration for snow and vapor but thickness for the skin heat reservoir', () => {
  const thin = { temperatureK: freezingK, skinTemperatureK: freezingK, thicknessM: 0.06, concentration: 0.6 }
  const thinCovered = stepSeaIce(thin, 0, stepS, capacity, 0.1, 1)
  expect(thinCovered.thicknessM).toBeLessThan(0.1)
  expect(thinCovered.snowWaterKgPerM2).toBe(1)
  expect(thinCovered.skinTemperatureK).toBe(freezingK)
  checkStorage(thinCovered, -snowFusionHeatJPerKg)

  const thick = { ...thin, thicknessM: 0.2, concentration: 0.4 }
  expect(() => stepSeaIce(thick, 0, stepS, capacity, 0.1)).toThrow('Invalid sea ice vapor exchange')
  const thickOpen = stepSeaIce(thick, -5e4, stepS, capacity, 0, 1)
  expect(thickOpen.snowWaterKgPerM2).toBe(0)
  expect(thickOpen.skinTemperatureK).toBeLessThan(freezingK)
  checkStorage(thickOpen, -5e4 - snowFusionHeatJPerKg)
})

it('cools liquid water to freezing before turning the remaining heat loss into thin ice', () => {
  const initial = { temperatureK: freezingK + 0.125, skinTemperatureK: freezingK + 0.125, thicknessM: 0 }
  const heat = -capacity * 0.125 - 0.02 * fusionHeat
  const result = stepSeaIce(initial, heat, stepS, capacity)
  expect(result.temperatureK).toBe(freezingK)
  expect(result.skinTemperatureK).toBe(freezingK)
  expect(result.thicknessM).toBeCloseTo(0.02, 15)
  expect(result.frozenWaterKgPerM2).toBeCloseTo(0.02 * 920, 12)
  expect(seaIceCovered(result.thicknessM)).toBe(false)
  checkStorage(result, heat)
  const covered = stepSeaIce(result, -0.09 * fusionHeat, stepS, capacity)
  expect(seaIceCovered(covered.thicknessM)).toBe(true)
  expect(covered.skinTemperatureK).toBe(freezingK)
  checkStorage(covered, -0.09 * fusionHeat)
})

it('implicitly conducts heat through covered ice while separately tracking skin cooling and basal growth', () => {
  const initial = { temperatureK: freezingK, skinTemperatureK: freezingK - 5, thicknessM: 0.5 }
  const heat = -60_000
  const result = stepSeaIce(initial, heat, stepS, capacity)
  const skinChangeFromFreezing = (heat - 5 * skinCapacity) / (skinCapacity + stepS * 2.03 / 0.5)
  expect(result.skinTemperatureK).toBeCloseTo(freezingK + skinChangeFromFreezing, 12)
  expect(result.thicknessM - initial.thicknessM).toBeCloseTo(-stepS * 2.03 / 0.5 * skinChangeFromFreezing / fusionHeat, 14)
  expect(seaIceAlbedo(result.skinTemperatureK)).toBeGreaterThan(seaIceAlbedo(freezingK))
  checkStorage(result, heat)
})

it.each([450, 900])('warms ice above the seawater freezing point without melting surface snow at %s seconds', seconds => {
  const depth = 0.5
  const snowWater = 33
  const snowDepth = 0.1
  const initial = { temperatureK: freezingK, skinTemperatureK: freezingK, thicknessM: depth, snowWaterKgPerM2: snowWater }
  const conductance = (2.03 * depth + 0.31 * snowDepth) / (depth + snowDepth) ** 2
  const heat = skinCapacity + conductance * seconds
  const warmer = stepSeaIce(initial, heat, seconds, capacity)
  expect(warmer.skinTemperatureK).toBe(freezingK + 1)
  expect(warmer.temperatureK).toBe(freezingK)
  expect(warmer.snowWaterKgPerM2).toBe(snowWater)
  expect(warmer.thicknessM).toBeCloseTo(depth - conductance * seconds / fusionHeat, 14)
  checkStorage(warmer, heat)

  const meltPoint = 273.16
  const atMeltPointHeat = (meltPoint - freezingK) * (skinCapacity + conductance * seconds)
  const snowMeltHeat = 2 * snowFusionHeatJPerKg
  const melting = stepSeaIce(initial, atMeltPointHeat + snowMeltHeat, seconds, capacity)
  expect(melting.skinTemperatureK).toBe(meltPoint)
  expect(melting.meltedSnowKgPerM2).toBeCloseTo(2, 14)
  expect(melting.thicknessM).toBeCloseTo(depth - (meltPoint - freezingK) * conductance * seconds / fusionHeat, 14)
  checkStorage(melting, atMeltPointHeat + snowMeltHeat)
})

it('stops conduction at the reference ice thickness bound without discarding surface heat', () => {
  const initial = { temperatureK: freezingK, skinTemperatureK: freezingK - 5, thicknessM: 9 }
  const heat = -4 * skinCapacity
  const result = stepSeaIce(initial, heat, stepS, capacity)
  expect(result.skinTemperatureK).toBe(freezingK - 9)
  expect(result.thicknessM).toBe(9)
  expect(result.frozenWaterKgPerM2).toBe(0)
  checkStorage(result, heat)
})

it('makes delayed basal cooling grow ice without using the heat intended to warm its surface', () => {
  const initial = { temperatureK: freezingK, skinTemperatureK: freezingK + 1, thicknessM: 1, snowWaterKgPerM2: 1 }
  const basalCooling = 5000
  const noCooling = stepSeaIce(initial, 0, stepS, capacity)
  const result = stepSeaIce(initial, 0, stepS, capacity, 0, 0, basalCooling)
  expect(result.skinTemperatureK).toBe(noCooling.skinTemperatureK)
  expect(result.snowWaterKgPerM2).toBe(noCooling.snowWaterKgPerM2)
  expect(result.thicknessM - noCooling.thicknessM).toBeCloseTo(basalCooling / fusionHeat, 14)
  checkStorage(result, -basalCooling)
})

it('charges the area-weighted melt cost to sea cells according to their capacity, not to land', () => {
  const weights = [1 / 8, 1 / 8, 1 / 4, 1 / 2]
  /** Apply the fixture's unequal surface area weights. */
  const areaMean = (field: Float64Array) => field.reduce((sum, value, point) => sum + weights[point] * value, 0)
  const thickness = Float64Array.of(11, 3, 6, 0)
  const result = seaIceCapExchange(thickness, Uint8Array.of(0, 0, 0, 1), areaMean)!
  expect(result.thicknessM).toEqual(Float64Array.of(9, 3, 6, 0))
  expect(result.coolingJPerM2[1]).toBe(2 * result.coolingJPerM2[2])
  expect(result.coolingJPerM2[3]).toBe(0)
  expect(areaMean(result.coolingJPerM2)).toBe(areaMean(result.meltJPerM2))
  expect(thickness[0]).toBe(11)
})

it('leaves overflow in place if the ocean cannot accept the full cooling cost', () => {
  /** Average the two equally weighted test cells. */
  const areaMean = (field: Float64Array) => (field[0] + field[1]) / 2
  const result = seaIceCapExchange(Float64Array.of(11, 8.5), undefined, areaMean)!
  expect(result.thicknessM).toEqual(Float64Array.of(10.5, 8.5))
  expect(areaMean(result.coolingJPerM2)).toBe(areaMean(result.meltJPerM2))
  expect(seaIceCapExchange(Float64Array.of(11, 9), undefined, areaMean)).toBeUndefined()
})

it('can retain snow on thinning ice without losing the retired skin heat reservoir', () => {
  const initial = { temperatureK: freezingK, skinTemperatureK: freezingK + 1, thicknessM: 0.1, snowWaterKgPerM2: 1 }
  const thin = stepSeaIce(initial, 0, stepS, capacity)
  expect(seaIceCovered(thin.thicknessM)).toBe(false)
  expect(thin.skinTemperatureK).toBe(freezingK)
  expect(thin.snowWaterKgPerM2).toBe(1)
  expect(thin.thicknessM).toBeCloseTo(initial.thicknessM - skinCapacity / fusionHeat, 14)
  checkStorage(thin, 0)
  const heat = thin.thicknessM * fusionHeat + snowFusionHeatJPerKg + 0.1 * capacity
  const openWater = stepSeaIce(thin, heat, stepS, capacity)
  expect(openWater.thicknessM).toBe(0)
  expect(openWater.snowWaterKgPerM2).toBe(0)
  expect(openWater.temperatureK).toBe(freezingK + 0.1)
  checkStorage(openWater, heat)
})

it('warms cold ice before melting and returns surplus melt energy to liquid water', () => {
  const initial = { temperatureK: freezingK, skinTemperatureK: freezingK - 4, thicknessM: 0.12 }
  const heat = 4 * skinCapacity + 0.03 * fusionHeat
  const thin = stepSeaIce(initial, heat, stepS, capacity)
  expect(thin.thicknessM).toBeCloseTo(0.09, 15)
  expect(thin.skinTemperatureK).toBe(freezingK)
  checkStorage(thin, heat)
  const surplus = 0.1 * capacity
  const melt = stepSeaIce(thin, thin.thicknessM * fusionHeat + surplus, stepS, capacity)
  expect(melt.thicknessM).toBe(0)
  expect(melt.frozenWaterKgPerM2).toBeCloseTo(-thin.thicknessM * 920, 12)
  expect(melt.temperatureK).toBe(freezingK + 0.1)
  checkStorage(melt, thin.thicknessM * fusionHeat + surplus)
  expect(() => stepSeaIce({ ...initial, temperatureK: freezingK + 1 }, 0, stepS, capacity)).toThrow(RangeError)
})

it.each([-5, 5])('closes ice mass and enthalpy with a signed vapor transfer of %s kg per square metre', vapor => {
  const initial = { temperatureK: freezingK, skinTemperatureK: freezingK, thicknessM: 0.25 }
  const heat = vapor * 328_000
  const result = stepSeaIce(initial, heat, stepS, capacity, vapor)
  expect(result.thicknessM).toBeCloseTo(initial.thicknessM - vapor / 920, 15)
  expect(result.frozenWaterKgPerM2).toBeCloseTo(0, 15)
  expect(result.iceWaterResidualKgPerM2).toBeLessThanOrEqual(result.iceWaterRoundoffBoundKgPerM2)
  checkStorage(result, heat)
})

it('handles loss of the last ice by sublimation without dropping the residual heat', () => {
  const initial = { temperatureK: freezingK, skinTemperatureK: freezingK - 4, thicknessM: 0.1 }
  const vapor = initial.thicknessM * 920
  const heat = vapor * 328_000 + 4 * skinCapacity + 0.125 * capacity
  const result = stepSeaIce(initial, heat, stepS, capacity, vapor)
  expect(result.thicknessM).toBe(0)
  expect(result.temperatureK).toBe(freezingK + 0.125)
  expect(result.iceWaterResidualKgPerM2).toBe(0)
  checkStorage(result, heat)
  expect(() => stepSeaIce(initial, heat, stepS, capacity, vapor + 1)).toThrow(RangeError)
})

it('stores snowfall on ice but debits its melting energy from open water', () => {
  const warm = { temperatureK: freezingK + 1, skinTemperatureK: freezingK + 1, thicknessM: 0 }
  const ocean = stepSeaIce(warm, 0, stepS, capacity, 0, 2)
  expect(ocean.snowWaterKgPerM2).toBe(0)
  expect(ocean.temperatureK).toBeCloseTo(warm.temperatureK - 2 * snowFusionHeatJPerKg / capacity, 12)
  checkStorage(ocean, -2 * snowFusionHeatJPerKg)

  const covered = { temperatureK: freezingK, skinTemperatureK: freezingK - 10, thicknessM: 0.25 }
  const bare = stepSeaIce(covered, 0, stepS, capacity)
  const snowy = stepSeaIce(covered, 0, stepS, capacity, 0, 2)
  expect(snowy.snowWaterKgPerM2).toBe(2)
  expect(snowy.frozenWaterKgPerM2).toBeLessThan(bare.frozenWaterKgPerM2)
  checkStorage(snowy, -2 * snowFusionHeatJPerKg)
})

it('applies the selected spectrum at the skin temperature, including the cold cap', () => {
  const albedo = { at273K: 0.4334774, maximum: 0.6058144 }
  expect(seaIceAlbedo(273, albedo)).toBe(albedo.at273K)
  expect(seaIceAlbedo(271, albedo)).toBeCloseTo(albedo.at273K + 0.05, 14)
  expect(seaIceAlbedo(253, albedo)).toBe(albedo.maximum)
  expect(seaIceAlbedo(273.16)).toBeCloseTo(0.496, 14)
})

it('removes snow before ice during sublimation and melting', () => {
  const covered = { temperatureK: freezingK, skinTemperatureK: freezingK, thicknessM: 0.12, snowWaterKgPerM2: 3 }
  const sublimation = stepSeaIce(covered, snowFusionHeatJPerKg, stepS, capacity, 1)
  expect(sublimation.snowWaterKgPerM2).toBe(2)
  expect(sublimation.thicknessM).toBe(covered.thicknessM)
  checkStorage(sublimation, snowFusionHeatJPerKg)

  const heat = 2 * snowFusionHeatJPerKg + 0.03 * fusionHeat
  const melt = stepSeaIce(sublimation, heat, stepS, capacity)
  expect(melt.snowWaterKgPerM2).toBe(0)
  expect(melt.meltedSnowKgPerM2).toBe(2)
  expect(melt.thicknessM).toBeCloseTo(0.09, 14)
  checkStorage(melt, heat)
})

it('freezes enough additional liquid to balance the latent heat of snow-to-ice conversion', () => {
  const covered = { temperatureK: freezingK, skinTemperatureK: freezingK, thicknessM: 0.1 }
  const snowfall = 21
  const converted = (snowfall - 11) * 920 / 1030
  const loaded = stepSeaIce(covered, 0, stepS, capacity, 0, snowfall)
  const additionalIceKgPerM2 = converted * (snowFusionHeatJPerKg / 328_000 - 1)
  expect(loaded.floodedSnowKgPerM2).toBeCloseTo(converted, 13)
  expect(loaded.snowWaterKgPerM2).toBeCloseTo(110 * (covered.thicknessM + converted / 920), 13)
  expect(loaded.frozenWaterKgPerM2).toBeCloseTo(additionalIceKgPerM2, 13)
  expect(loaded.snowWaterKgPerM2 + 920 * (loaded.thicknessM - covered.thicknessM)).toBeCloseTo(snowfall + additionalIceKgPerM2, 13)
  expect(loaded.snowResidualKgPerM2).toBeLessThanOrEqual(loaded.snowRoundoffBoundKgPerM2)
  expect(loaded.iceWaterResidualKgPerM2).toBeLessThanOrEqual(loaded.iceWaterRoundoffBoundKgPerM2)
  checkStorage(loaded, -snowfall * snowFusionHeatJPerKg)
})
