import { describe, expect, it } from 'vitest'
import { bodySwitchQuery } from './bodySwitch'
import { REGION_WINDOW_PARAM } from './regionWindow'

describe('bodySwitchQuery', () => {
  it('keeps the viewing state and drops what belongs to the previous body', () => {
    const params = new URLSearchParams('layer=koppen&month=3&sun=90&branch=pangea')
    params.set(REGION_WINDOW_PARAM, '1.16,-12.59,1070')
    params.set('draft', '1')
    params.set('measure', 'points')
    params.set('climateResult', 'result-7')
    params.set('settlement', '015335')
    expect(bodySwitchQuery(params)).toBe('?layer=koppen&month=3&sun=90&branch=pangea')
  })

  it('returns an empty string when nothing is left', () => {
    expect(bodySwitchQuery(new URLSearchParams('climateResult=result-7'))).toBe('')
  })

  it('does not mutate the current parameters', () => {
    const params = new URLSearchParams('layer=terrain&draft=1')
    bodySwitchQuery(params)
    expect(params.toString()).toBe('layer=terrain&draft=1')
  })
})
