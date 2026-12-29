import { expect, it } from 'vitest'
import { applyGasChanges, closed, dryProperties, gasChanges, setFraction, setPartial } from './mixture'

const air = { pressurePa: 100000, gases: { N2: 0.7808, O2: 0.2095, Ar: 0.0093, CO2: 0.0004 } }

it('dilutes CO2 without changing its partial pressure when nitrogen is added', () => {
  const result = setPartial(air, 'N2', 103080)!
  expect(result.pressurePa).toBe(125000)
  expect(result.gases.CO2 * 1e6).toBeCloseTo(320, 10)
  for (const gas of ['CO2', 'Ar', 'O2'] as const) {
    expect(result.gases[gas] * result.pressurePa).toBeCloseTo(air.gases[gas] * air.pressurePa, 9)
  }
  expect(air.gases.N2).toBe(0.7808)
  expect(applyGasChanges(air.gases, gasChanges(air.gases, result.gases)).N2).toBeCloseTo(result.gases.N2, 12)
})

it('balances against the selected gas or the unlocked pool at fixed pressure', () => {
  const rich = setFraction(air, 'O2', 0.25, 'N2', new Set())!
  expect(rich.pressurePa).toBe(air.pressurePa)
  expect(rich.gases).toEqual({ ...air.gases, N2: 0.7403, O2: 0.25 })
  const mixed = setFraction(air, 'CH4', 0.001, '', new Set(['Ar']))!
  expect(mixed.gases.Ar).toBe(air.gases.Ar)
  expect(mixed.gases.O2 / mixed.gases.N2).toBeCloseTo(air.gases.O2 / air.gases.N2, 12)
  expect(closed(mixed.gases)).toBe(true)
  expect(setFraction(air, 'O2', 1, 'N2', new Set())).toBeNull()
  expect(setFraction(air, 'O2', 0.3, '', new Set(['O2']))).toBeNull()
  expect(setPartial({ pressurePa: 1, gases: { O2: 1 } }, 'O2', 0)).toBeNull()
})

it('keeps missing CO2 absent, rejects overspending N2 and preserves unrecognized gases', () => {
  const base = { N2: 0.8, O2: 0.19, X: 0.01 }
  expect(applyGasChanges(base, { 'planet.o2_mole_fraction': 0.25 })).toEqual({ N2: 0.74, O2: 0.25, X: 0.01 })
  expect(closed(applyGasChanges(base, { 'planet.he_mole_fraction': 0.95 }))).toBe(false)
  expect(dryProperties(base)).toBeNull()
  expect(gasChanges(base, { ...base, CO2: 0 })).toEqual({ 'planet.co2_mole_fraction': 0 })
})

it('computes dry gas properties by mole and uses the actual mixture for CO2 mass', () => {
  const p = dryProperties(air.gases)!
  expect(p.molarMass).toBeCloseTo(28.966, 2)
  expect(p.gasConstantJPerKgK).toBeCloseTo(287, 0)
  expect(p.specificHeatJPerKgK).toBeCloseTo(1005, 0)
  expect(p.carbonDioxideMassFraction).toBeCloseTo(0.000608, 6)
  expect(dryProperties({ CO2: 1 })?.carbonDioxideMassFraction).toBe(1)
  expect(dryProperties({ He: 1 })?.gasConstantJPerKgK).toBeGreaterThan(2000)
})
