import { describe, expect, it } from 'vitest'
import { bodySpin, hostStar, resolveDisc, Surface, surfaceKind } from './surface'

describe('shared celestial surfaces', () => {
  it('selects explicit surfaces and leaves unknown moons rocky', () => {
    expect(surfaceKind({ body_type: 'star' })).toBe(Surface.star)
    expect(surfaceKind({ planet_type: 'gas_giant' })).toBe(Surface.gas)
    expect(surfaceKind({ planet_type: 'ice_giant' })).toBe(Surface.ice)
    expect(surfaceKind({ body_type: 'natural_satellite' })).toBe(Surface.rock)
  })

  it('uses observation days including retrograde spin and holds unknown periods still', () => {
    expect(bodySpin(4.5, 2)).toBeCloseTo(Math.PI / 2)
    expect(bodySpin(4.5, -2)).toBeCloseTo(-Math.PI / 2)
    expect(bodySpin(8, 0)).toBe(0)
    expect(bodySpin(8)).toBe(0)
  })

  it('keeps the current representation near the resolution threshold', () => {
    expect(resolveDisc(6, false)).toBe(true)
    expect(resolveDisc(5, true)).toBe(true)
    expect(resolveDisc(5, false)).toBe(false)
    expect(resolveDisc(3, true)).toBe(false)
  })

  it('lights a moon from its host star and terminates on circular catalogues', () => {
    const orbit = new Map([['planet', { parent_id: 'sun' }], ['moon', { parent_id: 'planet' }]])
    expect(hostStar('moon', orbit)).toBe('sun')
    orbit.set('planet', { parent_id: 'moon' })
    expect(hostStar('moon', orbit)).toBeUndefined()
  })
})
