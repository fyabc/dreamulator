import { expect, it } from 'vitest'
import { adjustment, nudge, sliderPosition, sliderValue, spinMinimum } from '../components/world/parameterScale'
import { stellarControls as controls } from './controls'

it.each([
  ['mass', 0.65, 0.651, 0.66],
  ['luminosity', 0.126, 0.127, 0.136],
  ['luminosity', 0.00126, 0.00127, 0.00136],
  ['luminosity', 0.34596, 0.34696, 0.35596],
  ['luminosity', 1, 1.01, 1.1],
  ['luminosity', 10, 10.1, 11],
  ['age_gyr', 5.9, 5.91, 6],
  ['metallicity', -0.19, -0.18, -0.09],
  ['temperature', 4365, 4375, 4465],
] as const)('adjusts %s from %s with normal and tenfold steps', (field, value, next, fast) => {
  const scale = controls[field]
  expect(nudge(scale, value, 1)).toBe(next)
  expect(nudge(scale, next, -1)).toBe(value)
  expect(nudge(scale, value, 10)).toBe(fast)
  const offset = spinMinimum(scale, value) ?? value
  const ticks = (value - offset) / adjustment(scale, value)
  expect(ticks).toBeCloseTo(Math.round(ticks), 8)
})

it('keeps drag ranges separate from typed values and physical limits', () => {
  expect(nudge(controls.mass, 0.08, -1)).toBe(0.08)
  expect(nudge(controls.mass, 2, 1)).toBe(2.001)
  expect(nudge(controls.mass, 120, 1)).toBe(120)
  expect(nudge(controls.age_gyr, 0.005, -1)).toBe(0.005)
  expect(nudge(controls.mass, 0.80347, 1)).toBe(0.80447)
  expect(sliderValue(controls.mass, 0.5)).toBe(0.4)
  expect(sliderValue(controls.luminosity, 0.5)).toBe(0.0707)
  expect(sliderValue(controls.temperature, 0.5)).toBe(4900)
  for (const scale of Object.values(controls)) {
    const [low, high] = scale.range
    expect(sliderPosition(scale, low)).toBe(0)
    expect(sliderPosition(scale, high)).toBe(1)
    expect(sliderValue(scale, 0)).toBe(low)
    expect(sliderValue(scale, 1)).toBe(high)
  }
})
