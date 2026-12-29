import { describe, expect, it } from 'vitest'
import enMap from '../i18n/locales/en/map.json'
import zhMap from '../i18n/locales/zh-CN/map.json'
import {
  consumersOf,
  creationParameters,
  parameterRegistry,
  parametersForGroup,
  parameterFallbackLabel,
  parameterTextKey,
  resolveParameterText,
} from './parameterRegistry'

function lookup(document: unknown, path: readonly string[]): unknown {
  let node: unknown = document
  for (const part of path) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[part]
  }
  return node
}

describe('parameterRegistry', () => {
  it('loads the shared first-slice entries', () => {
    expect(parameterRegistry.map(parameter => parameter.id)).toEqual([
      'planet.axial_tilt_deg',
      'planet.substellar_longitude_at_epoch_deg',
      'planet.rotation_period_days',
      'planet.albedo',
      'planet.surface_pressure_atm',
      'planet.co2_mole_fraction',
      'planet.o2_mole_fraction',
      'planet.ar_mole_fraction',
      'planet.ch4_mole_fraction',
      'planet.h2_mole_fraction',
      'planet.he_mole_fraction',
      'planet.ne_mole_fraction',
      'planet.kr_mole_fraction',
      'planet.so2_mole_fraction',
      'planet.nh3_mole_fraction',
    ])
  })

  it('groups by the UI layer', () => {
    expect(parametersForGroup('astronomy').map(parameter => parameter.id)).toEqual([
      'planet.axial_tilt_deg',
      'planet.substellar_longitude_at_epoch_deg',
      'planet.rotation_period_days',
      'planet.albedo',
    ])
    expect(parametersForGroup('climate').map(parameter => parameter.id)).toEqual([
      'planet.surface_pressure_atm',
      'planet.co2_mole_fraction',
      'planet.o2_mole_fraction',
      'planet.ar_mole_fraction',
      'planet.ch4_mole_fraction',
      'planet.h2_mole_fraction',
      'planet.he_mole_fraction',
      'planet.ne_mole_fraction',
      'planet.kr_mole_fraction',
      'planet.so2_mole_fraction',
      'planet.nh3_mole_fraction',
    ])
  })

  it('reports consumers and falls back for unknown ids', () => {
    expect(consumersOf('planet.albedo')).toEqual(['astronomy'])
    expect(consumersOf('planet.not_a_parameter')).toEqual([])
  })

  it('builds label/help keys from the full parameter id', () => {
    expect(parameterTextKey('planet.substellar_longitude_at_epoch_deg', 'label'))
      .toBe('parameterLab.params.planet.substellar_longitude_at_epoch_deg.label')
    expect(parameterTextKey('planet.albedo', 'help'))
      .toBe('parameterLab.params.planet.albedo.help')
  })

  it('falls back to a readable label instead of a raw key when missing', () => {
    expect(resolveParameterText('planet.missing_name_deg', 'label', () => false, key => key))
      .toBe('missing name deg')
    expect(resolveParameterText('planet.missing_name_deg', 'help', () => false, key => key)).toBe('')
    expect(resolveParameterText('planet.albedo', 'label', () => true, () => 'Bond albedo'))
      .toBe('Bond albedo')
    expect(parameterFallbackLabel('planet.albedo')).toBe('albedo')
  })

  it('provides zh-CN and en labels and help for every registered parameter', () => {
    for (const locale of [zhMap, enMap]) {
      for (const parameter of creationParameters) {
        for (const field of ['label', 'help'] as const) {
          const value = lookup(locale, parameterTextKey(parameter.id, field).split('.'))
          expect(typeof value, `${parameter.id}.${field}`).toBe('string')
          expect((value as string).trim().length, `${parameter.id}.${field}`).toBeGreaterThan(0)
          expect(value as string, `${parameter.id}.${field}`).not.toContain('parameterLab')
        }
      }
    }
  })
})
