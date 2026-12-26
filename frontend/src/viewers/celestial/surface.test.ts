import { describe, expect, it } from 'vitest'
import { stellarGlowSize, stellarRadiance } from './glow'
import { bodySpin, hostStar, resolveDisc, stellarConvection, Surface, surfaceKind } from './surface'

describe('shared celestial surfaces', () => {
  it('keeps the stellar halo outside the photosphere and fades to zero at its edge', () => {
    expect(stellarGlowSize(0)).toBe(4)
    for (const diameter of [4, 6, 12, 32, 560]) {
      expect(stellarGlowSize(diameter)).toBeGreaterThan(diameter)
    }
    expect(stellarRadiance(0)).toBe(1)
    expect(stellarRadiance(.1)).toBeGreaterThan(stellarRadiance(.5))
    expect(stellarRadiance(1)).toBe(0)
  })

  it('replays stellar convection by shot time with bounded frame-to-frame motion', () => {
    const initial = stellarConvection(0)
    expect(initial).toEqual([0, 0, 0])
    for (let i = 1; i <= 240; i++) {
      const t = i / 24
      const previous = stellarConvection(t - 1 / 24)
      const current = stellarConvection(t)
      expect(Math.max(...current.map((x, j) => Math.abs(x - previous[j])))).toBeLessThan(.025)
    }
    expect(stellarConvection(1)).not.toEqual(initial)
    expect(stellarConvection(0)).toEqual(initial)
  })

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
