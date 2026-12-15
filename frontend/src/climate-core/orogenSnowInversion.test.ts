import { expect, test } from 'vitest'
import { snowConductanceWm2K, snowInversionC } from './orogenSnowInversion.ts'

test('frozen snow under weak wind can cool past the former limit', () => {
  const conductance = snowConductanceWm2K(2 * Math.PI / 86_164)
  const calm = snowInversionC(-40, 3.2, 25.6, 0, 0, 1013.25, 9.81, conductance)
  const weak = snowInversionC(-40, 3.2, 25.6, 0, 3, 1013.25, 9.81, conductance)
  const strong = snowInversionC(-40, 3.2, 25.6, 0, 8, 1013.25, 9.81, conductance)
  expect(calm).toBeLessThan(weak)
  expect(weak).toBeLessThan(-10)
  expect(strong).toBeGreaterThan(weak)
  expect(strong).toBeLessThan(0)
})

test('snow warmed by enough shortwave has no cold surface inversion', () => {
  const conductance = snowConductanceWm2K(2 * Math.PI / 86_164)
  expect(snowInversionC(-40, 3.2, 25.6, 200, 0, 1013.25, 9.81, conductance)).toBe(0)
})
