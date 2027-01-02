import { describe, expect, it } from 'vitest'
import type { LabParameter, ParameterLabState } from '../../api/parameterLab'
import {
  changedParametersOf,
  classifyParameterLabError,
  isDraftInvalid,
  isParameterDraftable,
  isStaleDraft,
  parameterDraftError,
  parameterStatus,
  parseParameterInput,
  prunedDraft,
  remainingDraft,
} from './parameterLabState'

function parameter(overrides: Partial<LabParameter> = {}): LabParameter {
  return {
    id: 'planet.axial_tilt_deg',
    group: 'astronomy',
    value: 23.4,
    unit: 'deg',
    range: { minimum: 0, maximum: 180 },
    consumers: ['astronomy', 'climate'],
    source: 'layers/geological/input/planets.yaml',
    editable: true,
    reason: null,
    status: 'editable',
    inherited: false,
    ...overrides,
  }
}

function state(parameters: LabParameter[], revision = 'rev-1'): ParameterLabState {
  return {
    planet: 'planet_terra',
    branch: null,
    fork_layer: null,
    read_only: false,
    revision,
    parameters,
    affected: [],
    start_layer: null,
  }
}

describe('parameter lab status', () => {
  it('uses the backend status and derives it for older responses', () => {
    expect(parameterStatus(parameter({ status: 'read_only', editable: false, reason: 'read_only' })))
      .toBe('read_only')
    expect(parameterStatus({ ...parameter(), status: undefined, value: null, editable: false, reason: 'missing' }))
      .toBe('missing')
    expect(parameterStatus({ ...parameter(), status: undefined, editable: false, reason: 'fork' })).toBe('fork')
    expect(parameterStatus({ ...parameter(), status: undefined, inherited: true })).toBe('inherited')
    expect(parameterStatus({ ...parameter(), status: undefined, reason: 'read_only', editable: false }))
      .toBe('read_only')
  })

  it('allows fork drafts but blocks read-only and missing fields', () => {
    expect(isParameterDraftable(parameter({ editable: true }))).toBe(true)
    expect(isParameterDraftable(parameter({ status: 'inherited', inherited: true }))).toBe(true)
    expect(isParameterDraftable(parameter({ status: 'fork', editable: false, reason: 'fork' }))).toBe(true)
    expect(isParameterDraftable(parameter({ status: 'read_only', editable: false, reason: 'read_only' })))
      .toBe(false)
    expect(isParameterDraftable(parameter({ status: 'missing', value: null, editable: false, reason: 'missing' })))
      .toBe(false)
  })
})

describe('parameter lab draft values', () => {
  it('separates empty inputs from out-of-range values', () => {
    expect(parameterDraftError(parameter(), null)).toBe('empty')
    expect(parameterDraftError(parameter(), Number.NaN)).toBe('empty')
    expect(parameterDraftError(parameter(), -1)).toBe('range')
    expect(parameterDraftError(parameter(), 181)).toBe('range')
    expect(parameterDraftError(parameter({ range: { exclusiveMinimum: 0 } }), 0)).toBe('range')
    expect(parameterDraftError(parameter(), 45)).toBeNull()
  })

  it('parses empty and numeric inputs', () => {
    expect(parseParameterInput('')).toBeNull()
    expect(parseParameterInput('  ')).toBeNull()
    expect(parseParameterInput('0.5')).toBe(0.5)
    expect(parseParameterInput('1e')).toBeNull()
  })

  it('counts cleared values as edits and prunes untouched/unknown entries', () => {
    const tilt = parameter({ id: 'planet.axial_tilt_deg', value: 23.4 })
    const albedo = parameter({ id: 'planet.albedo', group: 'climate', value: 0.3, range: { minimum: 0, maximum: 1 } })
    const current = state([tilt, albedo])
    const draft = { 'planet.axial_tilt_deg': 25, 'planet.albedo': null, 'planet.unknown': 1 }
    expect(changedParametersOf(current, draft).map(item => item.id)).toEqual([
      'planet.axial_tilt_deg', 'planet.albedo',
    ])
    expect(prunedDraft(current, draft)).toEqual({ 'planet.axial_tilt_deg': 25, 'planet.albedo': null })
    expect(prunedDraft(current, { 'planet.axial_tilt_deg': 23.4 })).toEqual({})
    expect(isDraftInvalid([tilt, albedo], draft)).toBe(true)
    expect(isDraftInvalid([tilt], { 'planet.axial_tilt_deg': 25 })).toBe(false)
  })

  it('keeps unsaved edits from other sections after a partial save', () => {
    const tilt = parameter({ id: 'planet.axial_tilt_deg', value: 23.4 })
    const albedo = parameter({ id: 'planet.albedo', group: 'climate', value: 0.3, range: { minimum: 0, maximum: 1 } })
    const current = state([tilt, albedo])
    const draft = { 'planet.axial_tilt_deg': 25, 'planet.albedo': 0.4 }
    expect(remainingDraft(current, draft, { 'planet.albedo': 0.4 })).toEqual({
      'planet.axial_tilt_deg': 25,
    })
    expect(remainingDraft(current, draft, { 'planet.axial_tilt_deg': 25, 'planet.albedo': 0.4 })).toEqual({})
  })

  it('detects drafts based on a stale revision', () => {
    const tilt = parameter({ value: 23.4 })
    const current = state([tilt], 'rev-2')
    expect(isStaleDraft(current, { 'planet.axial_tilt_deg': 25 }, 'rev-1')).toBe(true)
    expect(isStaleDraft(current, {}, 'rev-1')).toBe(false)
    expect(isStaleDraft(current, { 'planet.axial_tilt_deg': 25 }, null)).toBe(false)
    expect(isStaleDraft(current, { 'planet.axial_tilt_deg': 25 }, 'rev-2')).toBe(false)
  })
})

describe('parameter lab errors', () => {
  it('reports concurrent edits and build locks consistently across both stores', () => {
    for (const error of [new Error('changed'), new Error('stale'), new DOMException('World changed', 'InvalidStateError')]) {
      expect(classifyParameterLabError(error)).toBe('conflict')
    }
    for (const error of [new Error('branch_busy'), new DOMException('Build already active', 'InvalidStateError'),
      Object.assign(new Error('Another local compute job is already active'), { status: 409 })]) {
      expect(classifyParameterLabError(error)).toBe('busy')
    }
  })

  it('separates revision conflicts from read-only rejections', () => {
    expect(classifyParameterLabError(new Error('The parameter files changed since the lab opened')))
      .toBe('error')
    expect(classifyParameterLabError(Object.assign(new Error('The parameter files changed since the lab opened'), { status: 409 })))
      .toBe('conflict')
    expect(classifyParameterLabError(Object.assign(new Error('This world is read-only'), { status: 409 })))
      .toBe('readonly')
    expect(classifyParameterLabError(Object.assign(new Error('Parameter is read-only: fork'), { status: 409 })))
      .toBe('readonly')
    expect(classifyParameterLabError(Object.assign(new Error('boom'), { status: 500 }))).toBe('error')
    expect(classifyParameterLabError(null)).toBeNull()
  })
})
