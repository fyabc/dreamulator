import type { ClimateTrialParameters } from '../api/climateTrials'

export type ClimateEditScope = 'climate' | 'world'
export type ClimateWorkspaceDraft = {
  baseline: ClimateTrialParameters
  revision: string | null
  changes: Partial<Record<keyof ClimateTrialParameters, number | null>>
  scope: ClimateEditScope
}

/** The draft belongs to this browser tab and editing destination. */
export function readClimateWorkspaceDraft(key: string): ClimateWorkspaceDraft | null {
  try {
    const value = sessionStorage.getItem(key)
    return value ? JSON.parse(value) as ClimateWorkspaceDraft : null
  } catch {
    return null
  }
}

export function persistClimateWorkspaceDraft(key: string, draft: ClimateWorkspaceDraft | null) {
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft))
    else sessionStorage.removeItem(key)
  } catch {
    // In-memory edits remain available when the browser has disabled session storage.
  }
}
