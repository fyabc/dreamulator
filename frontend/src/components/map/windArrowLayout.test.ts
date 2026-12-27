import { describe, expect, it } from 'vitest'
import { windSpeedScale } from '../../viewers/map/scalarLayers'
import { HEAD_DEPTH, WindArrowSpacing, windArrowLength } from './windArrowLayout'

describe('map wind arrows', () => {
  it('omits calm or missing wind and keeps a visible head in a breeze', () => {
    for (const speed of [0, NaN, Infinity]) expect(windArrowLength(speed)).toBe(0)
    expect(windArrowLength(0.01)).toBeGreaterThan(HEAD_DEPTH)
  })

  it('uses the same linear shaft scale up to the wind legend limit', () => {
    const max = windSpeedScale.max
    const shaft = (speed: number) => windArrowLength(speed) - HEAD_DEPTH
    expect(shaft(max / 4)).toBeCloseTo(shaft(max) / 4)
    expect(shaft(max / 2)).toBeCloseTo(shaft(max) / 2)
    expect(shaft(max * 2)).toBe(shaft(max))
  })

  it('thins crowded projections without reserving space for rejected points', () => {
    const frame = new WindArrowSpacing()
    const length = windArrowLength(3)
    expect(frame.accept(0, 0, length)).toBe(true)
    expect(frame.accept(16, 16, length)).toBe(false)
    expect(frame.accept(24, 24, length)).toBe(true)
    expect(new WindArrowSpacing().accept(16, 16, length)).toBe(true)
  })

  it('leaves clearance for long arrows pointing at one another', () => {
    const frame = new WindArrowSpacing()
    const length = windArrowLength(windSpeedScale.max)
    expect(frame.accept(0, 0, length)).toBe(true)
    expect(frame.accept(length, 0, length)).toBe(false)
    expect(frame.accept(length + 8, 0, length)).toBe(true)
  })
})
