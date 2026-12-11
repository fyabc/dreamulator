import { useOutletContext } from 'react-router-dom'
import type { UseMutationResult } from '@tanstack/react-query'
import type { LayerState } from '../../components/map/MapLayerPanel'
import type { ClimateTrialResult, SavedClimateTrial } from '../../api/climateTrials'
import type { EpsMapSource } from './useEpsMapSource'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'

export type MapMode = 'official' | 'trial'
export type MapResultChoice = 'base' | 'fast' | 'eps'
export type ClimateTrialSave = Pick<UseMutationResult<SavedClimateTrial, Error, string>,
  'mutate' | 'isPending' | 'variables' | 'data' | 'error'>
export type MapResultView = {
  current: MapResultChoice
  fastAvailable: boolean
  epsAvailable: boolean
  saved?: SavedClimateTrial
  select: (choice: MapResultChoice) => void
  newTrial: () => void
  save?: { run: () => void; pending: boolean; failed: boolean }
}

/** URL parameter holding the map's result source (official build or development result). */
export const RESULT_MODE_PARAM = 'result'

/**
 * Resolve the map mode from the URL. Without an explicit choice the map keeps
 * the previous default: a saved climate result opens as a development result,
 * everything else opens as the official build.
 */
export function resolveMapMode(param: string | null, saved: string | null | undefined): MapMode {
  if (param === 'development') return 'trial'
  if (param === 'official') return 'official'
  return saved ? 'trial' : 'official'
}

/** URL value for a mode (internal trial = development in the UI). */
export function resultModeValue(mode: MapMode): 'official' | 'development' {
  return mode === 'trial' ? 'development' : 'official'
}
export type ClimateTrialTime = { monthly: boolean; month: number }
export type EbmMapView = {
  result: ClimateTrialResult
  layers: LayerState
  setLayers: (state: LayerState) => void
  time: ClimateTrialTime
  setTime: (time: ClimateTrialTime) => void
}

export type MapTemperatureTrialSession = {
  ebm: EbmMapView | null
  epsDemo: OurEpsDemo | null
  registerEpsSource?: (source: EpsMapSource | null) => void
  open: boolean
  parametersOpen: boolean
  climateLabOpen: boolean
  mode: MapMode
  results: MapResultView
  openClimateLab: () => void
  closeClimateLab: () => void
  closePanels: () => void
  replaceElevation: () => void
}

export function useMapTemperatureTrial() {
  return useOutletContext<MapTemperatureTrialSession>()
}
