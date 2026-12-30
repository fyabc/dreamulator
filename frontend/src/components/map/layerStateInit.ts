/**
 * layerStateInit — build the initial per-layer opacity state.
 *
 * Kept out of MapLayerPanel.tsx (a pure component file) so the react-refresh
 * rule stays clean; both viewer pages use this for their `useState<LayerState>`
 * lazy initialisers.
 */

import type { ColorMode } from '../../viewers/map/types'
import { LAYER_HELP } from './helpContent'
import type { LayerState } from './MapLayerPanel'
import { seasonalClimateGroup, seasonalLayerByGroup, type SeasonalClimateGroup, type SeasonalClimateLayer } from '../../viewers/map/seasonalClimate'

type LayerOpacities = Record<ColorMode, number>

/** Default opacities: terrain base + coastline overlay, everything else off. */
const DEFAULT_LAYER_OPACITIES: LayerOpacities = {
  satellite: 0, terrain: 1, landsea: 0, plates: 0, boundaries: 0, coastlines: 1,
  koppen: 0, ucc: 0, currents: 0, winds: 0, windSpeed: 0, biomes: 0, npp: 0, domesticable: 0,
  soil: 0, provinces: 0, temperature: 0, precipitation: 0, temperatureError: 0,
  temperatureRange: 0, driestMonthPrecipitation: 0,
  precipitationError: 0, pressureError: 0, windError: 0, currentError: 0,
  pressure: 0, slp: 0, habitable: 0, agriculture: 0, namingRegions: 0, settlements: 0, roads: 0, shipping: 0, districts: 0, rivers: 0,
  epsClouds: 0, epsMoisture: 0, epsIce: 0, epsRadiation: 0, epsSurfaceEnergy: 0,
}

/** True when the layer kind participates in a single-slot (radio) UI. */
function isRadioKind(kind: string): boolean {
  return kind === 'base' || kind === 'thematic'
}

const overlayLinks = ['plates', 'rivers', 'roads', 'shipping', 'districts', 'settlements', 'winds', 'currents'] as const

export function linkedOverlays(state: LayerState) {
  return overlayLinks.filter(layer => state.layers[layer] > 0).join(',')
}

/** A bare settlement link must survive startup until its marker layer loads. */
export function syncLinkedOverlays(params: URLSearchParams, overlays: string) {
  const wasVisible = params.get('overlays')?.split(',').includes('settlements')
  if (wasVisible && !overlays.split(',').includes('settlements')) params.delete('settlement')
  if (overlays) params.set('overlays', overlays)
  else params.delete('overlays')
}

export function initialLayerState(layerParam: string | null, isEarth: boolean, overlayParam?: string | null): LayerState {
  const state = applyLayerLink({ layers: { ...DEFAULT_LAYER_OPACITIES } }, layerParam, isEarth)
  const requested = overlayParam?.split(',').map(id => id === 'lakes' ? 'rivers' : id)
  for (const id of overlayLinks) {
    if (!requested?.includes(id)) continue
    state.layers[id] = id === 'plates' || id === 'winds' || id === 'currents' ? applyLayerLink(state, id, isEarth).layers[id] : 1
  }
  return state
}

/** Follow a new deep link without resetting independent overlays or the current camera. */
export function applyLayerLink(previous: LayerState, layerParam: string | null, isEarth: boolean): LayerState {
  if (!layerParam || layerParam === activeMainLayerId(previous)) return previous
  const entry = LAYER_HELP.find(
    (l) => l.id === layerParam &&
      !l.devOnly && !l.experimentalOnly && !l.monthlyOnly && !l.epsOnly &&
      (!l.earthOnly || isEarth),
  )
  if (!entry) return previous
  const layers = { ...previous.layers }
  if (isRadioKind(entry.kind)) {
    for (const other of LAYER_HELP) {
      if (other.kind === entry.kind || (entry.kind === 'base' && other.kind === 'thematic')) layers[other.id] = 0
    }
  }
  layers[entry.id] = entry.defaultOpacity > 0 ? entry.defaultOpacity : entry.kind === 'base' ? 1 : 0.85
  return withWindSpeedArrows(previous, { layers })
}

/** Selecting the wind-speed layer opts into arrows. Later toggles are independent. */
export function withWindSpeedArrows(previous: LayerState, next: LayerState): LayerState {
  return previous.layers.windSpeed <= 0 && next.layers.windSpeed > 0 && next.layers.winds <= 0
    ? { ...next, layers: { ...next.layers, winds: 0.85 } } : next
}

/** Switch the active group to another variable while retaining its opacity and overlays. */
export function withClimateVariable(state: LayerState, layer: SeasonalClimateGroup | SeasonalClimateLayer): LayerState {
  const group = seasonalClimateGroup(layer)
  if (!group) return state
  const seasonal = seasonalLayerByGroup[group]
  const opacity = state.layers[group] || state.layers[seasonal] || 0.85
  return { layers: { ...state.layers, [group]: 0, [seasonal]: 0, [layer]: opacity }, inspectedLayer: layer }
}

/**
 * The currently active MAIN layer (thematic slot first, then base slot) — the
 * value mirrored back into the `?layer=` URL param when the user switches
 * layers, so the URL stays a shareable deep link as the view changes.
 * Null when both radio slots are off (thematic "none" + base "none").
 */
export function activeMainLayerId(state: LayerState): ColorMode | null {
  const layers = state.layers
  const thematic = LAYER_HELP.find((l) => l.kind === 'thematic' && (layers[l.id] ?? 0) > 0)
  if (thematic) return thematic.id
  const base = LAYER_HELP.find((l) => l.kind === 'base' && (layers[l.id] ?? 0) > 0)
  return base?.id ?? null
}

export function inspectionLayerId(state: LayerState): ColorMode | null {
  const layer = state.inspectedLayer
  // River hover is independent of the underlying terrain or climate readout.
  return layer && layer !== 'rivers' && state.layers[layer] > 0
    ? layer : activeMainLayerId(state)
}
