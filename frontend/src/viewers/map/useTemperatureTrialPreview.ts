import { useOutletContext } from 'react-router-dom'
import type { LayerState } from '../../components/map/MapLayerPanel'
import type { ClimateTrialResult } from '../../api/climateTrials'
import type { EpsMapSource } from './useEpsMapSource'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'

export type MapMode = 'official' | 'trial'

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
export type MapLabPanel = 'parameters' | 'climate'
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
  compactLabButton: boolean
  registerEpsSource?: (source: EpsMapSource | null) => void
  open: boolean
  mode: MapMode
  /** A development result is loaded, whatever the current mode. */
  hasResult: boolean
  selectMode: (mode: MapMode) => void
  openPanel: (panel?: MapLabPanel) => void
  closePanel: () => void
  attachPanel: (slot: HTMLDivElement | null) => void
  replaceElevation: () => void
}

export function useMapTemperatureTrial() {
  return useOutletContext<MapTemperatureTrialSession>()
}
