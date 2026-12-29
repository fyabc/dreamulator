import type { StellarSettings } from '../../stellar/model'
import { createContext, useContext, useLayoutEffect } from 'react'
import type { ParameterLabState } from '../../api/parameterLab'
import type { WorldScope } from './useWorldScope'

export type WorldParameterSection = 'astronomy' | 'terrain' | 'climate'

export type ParameterDifference = { key: string; label: string; before: number | null; after: number | null;
  section?: WorldParameterSection }
export type WorkspaceDraft = {
  kind: 'world' | 'grid' | 'browser-planet'
  storageKey: string
  revision: string
  planet?: string
  changes: ParameterDifference[]
  valid: boolean
}

export const worldParametersPanelId = 'world-parameter-workspace'
export const worldParametersButtonId = 'world-parameter-workspace-button'
export const climateLabPanelId = 'map-climate-lab'
export const climateLabButtonId = 'map-climate-lab-button'

export const planetParameterDraftKey = (scope: string, planet: string) =>
  `dreamulator-world-planet-draft-v1:${scope}:${planet}`

/** The mounted editor owns its revision, draft and permission checks. */
export interface PlanetEditorLink {
  world: string
  state: ParameterLabState
  draft: Record<string, number | null>
  apply: ((changes: Record<string, number>) => void) | null
}

export interface WorldParameterWorkspace {
  stellarInputs?: StellarSettings
  structureLocked?: boolean
  planetEditor: PlanetEditorLink | null
  registerEditor: (editor: PlanetEditorLink | null) => void
  scope: WorldScope | null
  planet: string | null
  open: boolean
  section: WorldParameterSection
  climateLab: {
    host: HTMLElement | null
    tabsHost: HTMLElement | null
    open: boolean
    show: () => void
    close: () => void
    reportTrials: (active: boolean, locked: boolean) => void
  }
  openEditor: (section?: WorldParameterSection) => void
  closeEditor: () => void
  reportDraft: (key: string, count: number) => void
  drafts: readonly WorkspaceDraft[]
  reportParameterDraft: (section: WorldParameterSection, draft: WorkspaceDraft | null) => void
}

export const WorldParameterContext = createContext<WorldParameterWorkspace | null>(null)

/** The world layout owns the editor so changing views preserves its session. */
export function useWorldParameterWorkspace() {
  return useContext(WorldParameterContext)
}

/** Publish the current formal draft for the experiment pane and branch dialog. */
export function useReportParameterDraft(section: WorldParameterSection, draft: WorkspaceDraft | null) {
  const report = useWorldParameterWorkspace()?.reportParameterDraft
  useLayoutEffect(() => {
    report?.(section, draft)
  }, [section, draft, report])
  useLayoutEffect(() => () => report?.(section, null), [section, report])
}
