import { describe, expect, it } from 'vitest'
import type { PlanetEditorLink } from '../components/world/worldParameterWorkspace'
import { applyTrialOverrides, epsTrialFields, spinTrialFields } from '../eps/mapTrialParameters'
import { clearTrialOverrides, fastTrialDefaults, fastTrialForcing, matchingEditor, trialBaseline, trialTransfer } from './trialParameterSync'

function editor(): PlanetEditorLink {
  const common = { range: null, consumers: [], unit: null, source: null, editable: true, reason: null }
  return {
    world: 'w', draft: {}, apply: () => {},
    state: {
      planet: 'p', branch: null, fork_layer: null, read_only: false, revision: 'r', affected: [], start_layer: null,
      parameters: [
        { ...common, id: 'planet.axial_tilt_deg', value: 20, group: 'astronomy' },
        { ...common, id: 'planet.rotation_period_days', value: 1, group: 'astronomy' },
        { ...common, id: 'planet.surface_pressure_atm', value: 1.2, group: 'climate' },
      ],
    },
  }
}

describe('world drafts and climate trial overrides', () => {
  it('only links the current world, planet and branch', () => {
    const link = editor()
    expect(matchingEditor(link, 'w', 'p', null)).toBe(link)
    expect(matchingEditor(link, 'other', 'p', null)).toBeNull()
    expect(matchingEditor(link, 'w', 'moon', null)).toBeNull()
    expect(matchingEditor(link, 'w', 'p', 'experiment')).toBeNull()
    expect(trialBaseline(null).values).toEqual({})
  })

  it('follows drafts unless overridden, and reset resumes the latest draft', () => {
    const link = editor()
    const overrides = { axial_tilt_deg: 33, eccentricity: 0.1 }
    link.draft = { 'planet.axial_tilt_deg': 29 }
    const { values, drafts } = trialBaseline(link)
    expect(drafts).toEqual(new Set(['axial_tilt_deg']))
    const spin = { axial_tilt_deg: 20, rotation_period_days: 1 }
    expect(applyTrialOverrides(spin, { ...values, ...overrides }).axial_tilt_deg).toBe(33)
    const remaining = clearTrialOverrides(overrides, spinTrialFields.map(field => field.key))
    expect(remaining).toEqual({ eccentricity: 0.1 })
    expect(applyTrialOverrides(spin, { ...values, ...remaining }).axial_tilt_deg).toBe(29)
    link.draft['planet.axial_tilt_deg'] = null
    expect(applyTrialOverrides(spin, trialBaseline(link).values).axial_tilt_deg).toBeNaN()
  })

  it('keeps absent CO2 distinct from zero and checks the nitrogen budget before transfer', () => {
    const link = editor()
    const id = 'planet.co2_mole_fraction'
    link.state.parameters.push({ ...link.state.parameters[2], id, value: null, range: { minimum: 0, maximum: 0.78 } })
    expect(trialBaseline(link).values.co2Ppm).toBeUndefined()
    link.draft = { [id]: 0 }
    expect(trialBaseline(link).values.co2Ppm).toBe(0)
    link.draft = { [id]: 0.0014 }
    expect(trialBaseline(link).values.co2Ppm).toBe(1400)
    const apply = (co2Ppm: number) => trialTransfer(link, epsTrialFields.atmosphere, { co2Ppm })
    expect(apply(800)?.changes).toEqual({ [id]: 0.0008 })
    expect(apply(790000)?.valid).toBe(false)
  })

  it('does not commit a displayed reference concentration or pressure rounding as an override', () => {
    const input = { axial_tilt_deg: 22, rotation_period_days: 1, orbital_period_days: 360, surface_pressure_hpa: 1215.9000000000003 }
    const values = { ...fastTrialDefaults(input), seaLevelPressureHpa: 1215.9 }
    expect(fastTrialForcing(values, input, false)).toEqual({ axial_tilt_deg: 22, rotation_period_days: 1 })
    expect(fastTrialForcing(values, input, true).co2_mole_fraction).toBe(0.000362)
    expect(fastTrialForcing(values, { ...input, co2_mole_fraction: 0.000362 }, true).co2_mole_fraction).toBeUndefined()
  })

  it('converts pressure both ways and only transfers explicitly mapped inputs', () => {
    const link = editor()
    expect(trialBaseline(link).values.seaLevelPressureHpa).toBe(1215.9)
    const overrides = { seaLevelPressureHpa: 810.6, co2Ppm: 611, gravityMPerS2: 11, axial_tilt_deg: 33 }
    const result = trialTransfer(link, epsTrialFields.atmosphere, overrides)
    expect(result).toEqual({ changes: { 'planet.surface_pressure_atm': 0.8 },
      keys: ['seaLevelPressureHpa'], valid: true, section: 'climate' })
    expect(trialTransfer(link, epsTrialFields.planet, overrides)).toBeNull()
    expect(trialTransfer(link, epsTrialFields.orbit, overrides)?.changes).toEqual({ 'planet.axial_tilt_deg': 33 })
    expect(link.draft).toEqual({})
  })

  it('respects field permissions, missing inputs and both sets of bounds', () => {
    const link = editor()
    const transfer = (axial_tilt_deg: number | null) => trialTransfer(link, spinTrialFields, { axial_tilt_deg })
    expect(transfer(null)?.valid).toBe(false)
    expect(transfer(181)?.valid).toBe(false)
    link.state.parameters[0].range = { maximum: 40 }
    expect(transfer(41)?.valid).toBe(false)
    link.state.read_only = true
    expect(transfer(25)).toBeNull()
    link.state.read_only = false
    link.state.parameters[0].editable = false
    expect(transfer(25)).toBeNull()
    link.state.parameters.shift()
    expect(transfer(25)).toBeNull()
  })
})
