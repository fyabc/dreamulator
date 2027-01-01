import { expect, it } from 'vitest'
import { MotionResolution } from './motionResolution'

it('keeps isolated stalls and idle views at native resolution', () => {
  const resolution = new MotionResolution()
  expect(resolution.update(200, true, 1440 * 900)).toBe(1)
  for (let i = 1; i <= 8; i++) {
    expect(resolution.update(33, false, 1440 * 900)).toBe(1)
  }
})

it('holds one scale across short pauses and restores the full viewport after motion', () => {
  const resolution = new MotionResolution()
  for (let i = 1; i <= 4; i++) resolution.update(33, true, 1440 * 900)
  expect(resolution.update(18, true, 1440 * 900)).toBeCloseTo(2 / 3)
  expect(resolution.update(400, false, 1440 * 900)).toBeCloseTo(2 / 3)
  expect(resolution.update(100, false, 1440 * 900)).toBeCloseTo(2 / 3)
  expect(resolution.update(60, false, 1440 * 900)).toBe(1)
})

it('does not shrink an already small viewport', () => {
  const resolution = new MotionResolution()
  for (let i = 1; i <= 8; i++) {
    expect(resolution.update(33, true, 390 * 844)).toBe(1)
  }
})
