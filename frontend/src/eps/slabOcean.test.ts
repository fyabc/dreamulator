import { expect, it } from 'vitest'
import { createSlabOcean } from './slabOcean'

it('balances radiative and turbulent energy with the expected heat capacity and sign', () => {
  const capacity = 50 * 1030 * 4180
  const ocean = createSlabOcean(50)
  for (const [radiation, sensible, latent] of [[70000, 12000, 8000], [-45000, -4000, -1000], [5000, 3000, 2000]]) {
    const result = ocean.step(290, radiation, sensible, latent)
    const heat = radiation - sensible - latent
    expect(result.temperatureK).toBe(290 + heat / capacity)
    expect(Math.abs(result.storedHeatJPerM2 - heat)).toBeLessThanOrEqual(result.storageRoundoffBoundJPerM2)
  }
  const shallow = createSlabOcean(25).step(290, 100000, 0, 0)
  const deep = ocean.step(290, 100000, 0, 0)
  expect(shallow.temperatureK - 290).toBeCloseTo(2 * (deep.temperatureK - 290), 12)
  expect(() => createSlabOcean(0)).toThrow(RangeError)
  expect(() => ocean.step(290, Infinity, 0, 0)).toThrow(RangeError)
})
