import { createContext, useContext } from 'react'
import type { WorldScope } from './useWorldScope'

export type WorldParameterSection = 'astronomy' | 'terrain' | 'climate'

export const worldParametersPanelId = 'world-parameter-workspace'
export const worldParametersButtonId = 'world-parameter-workspace-button'
export const climateLabPanelId = 'map-climate-lab'
export const climateLabButtonId = 'map-climate-lab-button'

export const planetParameterDraftKey = (scope: string, planet: string) =>
  `dreamulator-world-planet-draft-v1:${scope}:${planet}`

export interface WorldParameterWorkspace {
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
}

export const WorldParameterContext = createContext<WorldParameterWorkspace | null>(null)

/** The world layout owns the editor so changing views preserves its session. */
export function useWorldParameterWorkspace() {
  return useContext(WorldParameterContext)
}
