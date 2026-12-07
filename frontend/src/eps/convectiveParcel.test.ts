import { expect, it } from 'vitest'
import { liftConvectiveParcel } from './convectiveParcel'
import { tetensSaturation, TRIPLE_POINT_K, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn'

const dryAirGasConstantJPerKgK = 287
const dryAirHeatCapacityJPerKgK = dryAirGasConstantJPerKgK / 0.286
const dryToVaporGasConstantRatio = dryAirGasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K

it('uses the derivative of Tetens specific humidity at fixed pressure', () => {
  const temperatureK = TRIPLE_POINT_K
  const pressurePa = 90_000
  const deltaK = 0.001
  const saturation = tetensSaturation(temperatureK, pressurePa, dryToVaporGasConstantRatio)
  const warmer = tetensSaturation(temperatureK + deltaK, pressurePa, dryToVaporGasConstantRatio)
  const colder = tetensSaturation(temperatureK - deltaK, pressurePa, dryToVaporGasConstantRatio)
  expect(saturation.specificHumidity).toBeCloseTo(dryToVaporGasConstantRatio * 610.78
    / (pressurePa - (1 - dryToVaporGasConstantRatio) * 610.78), 14)
  expect(saturation.derivativePerK).toBeCloseTo((warmer.specificHumidity - colder.specificHumidity) / (2 * deltaK), 11)
})

it('preserves parcel humidity exactly when dry lifting does not achieve saturation', () => {
  const parcel = { temperatureK: 292, pressurePa: 98_000, specificHumidity: 0.001 }
  const lifted = liftConvectiveParcel(parcel, 92_000, dryAirGasConstantJPerKgK, dryAirHeatCapacityJPerKgK)
  expect(lifted).toEqual({ temperatureK: 292 * (92_000 / 98_000) ** 0.286, pressurePa: 92_000,
    specificHumidity: parcel.specificHumidity, condensed: false })
})

it('condenses and becomes buoyant in the warm near-threshold native fixture', () => {
  const parcel = { temperatureK: 292.351143703981, pressurePa: 97950.20552835909, specificHumidity: 0.01095711470510453 }
  const pressurePa = 92053.0712180989
  const lifted = liftConvectiveParcel(parcel, pressurePa, dryAirGasConstantJPerKgK, dryAirHeatCapacityJPerKgK)
  expect(lifted.condensed).toBe(true)
  expect(lifted.temperatureK).toBeGreaterThan(287.108139049361)
  expect(lifted.specificHumidity).toBeLessThan(parcel.specificHumidity)
  const dryLiftTemperatureK = parcel.temperatureK * (pressurePa / parcel.pressurePa) ** 0.286
  const initialExcess = parcel.specificHumidity - tetensSaturation(dryLiftTemperatureK, pressurePa, dryToVaporGasConstantRatio).specificHumidity
  const finalSaturation = tetensSaturation(lifted.temperatureK, pressurePa, dryToVaporGasConstantRatio).specificHumidity
  expect(Math.abs(lifted.specificHumidity - finalSaturation)).toBeLessThan(initialExcess / 100_000)
})

it.each([[260, 2.834e6], [290, 2.5e6]])('uses the phase-appropriate latent heat at %s K', (temperatureK, latentHeatJPerKg) => {
  const pressurePa = 90_000
  const specificHumidity = tetensSaturation(temperatureK, pressurePa, dryToVaporGasConstantRatio).specificHumidity + 1e-7
  const lifted = liftConvectiveParcel({ temperatureK, pressurePa, specificHumidity }, pressurePa,
    dryAirGasConstantJPerKgK, dryAirHeatCapacityJPerKgK)
  const moistHeatCapacity = dryAirHeatCapacityJPerKgK * (1 - specificHumidity) + 1850 * specificHumidity
  expect(lifted.condensed).toBe(true)
  expect((lifted.temperatureK - temperatureK) * moistHeatCapacity)
    .toBeCloseTo((specificHumidity - lifted.specificHumidity) * latentHeatJPerKg, 10)
})
