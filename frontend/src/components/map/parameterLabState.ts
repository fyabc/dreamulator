import { inParameterRange } from '../../api/parameterRegistry'
import type { LabParameter, ParameterLabState } from '../../api/parameterLab'

/** Draft values; null is an explicitly cleared input, undefined is untouched. */
export type ParameterDraft = Record<string, number | null>

export type ParameterDraftError = 'empty' | 'range' | null

export type ParameterLabErrorKind = 'conflict' | 'readonly' | 'error' | null

export type ParameterStatus = 'editable' | 'inherited' | 'fork' | 'read_only' | 'missing' | string

/**
 * Display state of one parameter. Older API responses that predate `status`
 * are derived from `editable`/`reason`/`inherited`/`value`.
 */
export function parameterStatus(parameter: LabParameter): ParameterStatus {
  if (parameter.status) return parameter.status
  if (parameter.reason === 'fork') return 'fork'
  if (parameter.reason === 'read_only') return 'read_only'
  if (parameter.editable && parameter.value === null) return 'editable'
  if (parameter.reason === 'missing' || parameter.value === null) return 'missing'
  if (!parameter.editable) return parameter.reason ?? 'missing'
  return parameter.inherited ? 'inherited' : 'editable'
}

/** Earlier-layer parameters may be edited as drafts for Save as branch. */
export function isParameterDraftable(parameter: LabParameter): boolean {
  return parameter.editable || parameterStatus(parameter) === 'fork' || parameter.reason === 'fork'
}

export function parameterDraftError(parameter: LabParameter, value: number | null): ParameterDraftError {
  if (value === null || !Number.isFinite(value)) return 'empty'
  return inParameterRange(value, parameter.range ?? {}) ? null : 'range'
}

export function parseParameterInput(raw: string): number | null {
  if (raw.trim() === '') return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

export function parameterDraftValue(parameter: LabParameter, draft: ParameterDraft): number | null {
  return draft[parameter.id] !== undefined ? draft[parameter.id] : parameter.value
}

export function isParameterModified(parameter: LabParameter, draft: ParameterDraft): boolean {
  return draft[parameter.id] !== undefined && draft[parameter.id] !== parameter.value
}

export function changedParametersOf(state: ParameterLabState | undefined, draft: ParameterDraft) {
  return (state?.parameters ?? []).filter(parameter => isParameterModified(parameter, draft))
}

/** Drop untouched/unknown entries so drafts only persist real edits. */
export function prunedDraft(state: ParameterLabState | undefined, draft: ParameterDraft): ParameterDraft {
  if (!state) return draft
  return Object.fromEntries(Object.entries(draft).filter(([id, value]) => {
    const parameter = state.parameters.find(item => item.id === id)
    return parameter !== undefined && value !== parameter.value
  }))
}

/** Keep unsaved changes after a partial save (e.g. another section). */
export function remainingDraft(
  state: ParameterLabState | undefined,
  draft: ParameterDraft,
  updated: Record<string, number>,
): ParameterDraft {
  const remaining = changedParametersOf(state, draft).filter(parameter => !(parameter.id in updated))
  return Object.fromEntries(remaining.map(parameter => [parameter.id, draft[parameter.id]]))
}

export function isDraftInvalid(
  parameters: readonly LabParameter[],
  draft: ParameterDraft,
): boolean {
  return parameters.some(parameter => {
    if (!isParameterDraftable(parameter)) return true
    return parameterDraftError(parameter, parameterDraftValue(parameter, draft)) !== null
  })
}

export function isStaleDraft(
  state: ParameterLabState | undefined,
  draft: ParameterDraft,
  baseRevision: string | null,
): boolean {
  return Boolean(
    state && baseRevision !== null && baseRevision !== state.revision &&
    changedParametersOf(state, draft).length > 0,
  )
}

/** Separate a revision conflict from a read-only rejection (both use HTTP 409). */
export function classifyParameterLabError(error: unknown): ParameterLabErrorKind {
  if (!error) return null
  if (error instanceof DOMException && error.name === 'InvalidStateError') return 'conflict'
  const status = typeof error === 'object' && error !== null && 'status' in error
    ? (error as { status?: unknown }).status
    : undefined
  const message = error instanceof Error ? error.message : ''
  if (status === 409) return /changed since/i.test(message) ? 'conflict' : 'readonly'
  return 'error'
}
