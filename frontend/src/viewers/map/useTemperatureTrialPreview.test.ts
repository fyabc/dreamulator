import { describe, expect, it } from 'vitest'
import type { TemperaturePreview } from '../../playground/temperaturePreview'
import type { ClimateTrialResult } from '../../api/climateTrials'
import {
  RESULT_MODE_PARAM,
  developmentResultPresent,
  resolveMapMode,
  resultModeValue,
} from './useTemperatureTrialPreview'

describe('map result mode in the URL', () => {
  it('uses an explicit URL choice', () => {
    expect(resolveMapMode('development', null)).toBe('trial')
    expect(resolveMapMode('official', 'saved')).toBe('official')
  })

  it('falls back to a saved result, then the official build', () => {
    expect(resolveMapMode(null, 'saved')).toBe('trial')
    expect(resolveMapMode(null, null)).toBe('official')
    expect(resolveMapMode('unknown', 'saved')).toBe('trial')
  })

  it('writes development for the internal trial mode', () => {
    expect(resultModeValue('trial')).toBe('development')
    expect(resultModeValue('official')).toBe('official')
    expect(RESULT_MODE_PARAM).toBe('result')
  })
})

describe('development result presence', () => {
  // Opaque stand-ins: the predicate only asks whether a result exists.
  const preview = {} as TemperaturePreview
  const result = {} as ClimateTrialResult

  it('is true for a light preview or a full result, whatever the shown mode', () => {
    expect(developmentResultPresent(preview, null)).toBe(true)
    expect(developmentResultPresent(null, result)).toBe(true)
    expect(developmentResultPresent(preview, result)).toBe(true)
  })

  it('is false only without any development result', () => {
    expect(developmentResultPresent(null, null)).toBe(false)
  })
})
