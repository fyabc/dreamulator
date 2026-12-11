import { describe, expect, it } from 'vitest'
import { scaleBar, scaleLabel } from './regionScaleBar'

describe('regionScaleBar', () => {
  it('picks the longest 1/2/5 bar that fits', () => {
    expect(scaleBar(1)).toEqual({ km: 100, px: 100 })
    expect(scaleBar(0.1)).toEqual({ km: 10, px: 100 })
    expect(scaleBar(0.3)?.km).toBe(20)
    expect(scaleBar(0.07)?.km).toBe(5)
    expect(scaleBar(0.07)?.px).toBeCloseTo(71.43, 2)
  })

  it('drops below one metre and rejects invalid inputs', () => {
    expect(scaleBar(1e-6)).toBeNull()
    expect(scaleBar(0)).toBeNull()
    expect(scaleBar(Number.NaN)).toBeNull()
  })

  it('labels metres under a kilometre and kilometres above', () => {
    expect(scaleLabel(0.5)).toBe('500 m')
    expect(scaleLabel(2.5)).toBe('2.5 km')
    expect(scaleLabel(100)).toBe('100 km')
  })
})
