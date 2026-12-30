import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { ColorMode, CVTMesh } from '../../viewers/map/types'
import { monthlyWindVectors, scalarFields, windMagnitude } from '../../viewers/map/scalarLayers'
import { seasonalLayerByGroup } from '../../viewers/map/seasonalClimate'
import { isMonthlyLayer, monthlyLayers, type MonthlyLayer } from './climateTime'
import type { LayerState } from './MapLayerPanel'

/** The panel and toolbar must agree on which members share one radio row. */
export const mapTopics = {
  terrain: ['terrain', 'landsea'],
  temperature: ['temperature', seasonalLayerByGroup.temperature],
  precipitation: ['precipitation', seasonalLayerByGroup.precipitation],
  pressure: ['pressure', 'slp'],
  vegetation: ['biomes', 'npp'],
} as const satisfies Record<string, readonly ColorMode[]>

export function mapTopic(layer: ColorMode | null, available: ReadonlySet<ColorMode>, earth: boolean) {
  if (!layer) return
  for (const [name, fields] of Object.entries(mapTopics)) {
    if (!fields.some(id => id === layer)) continue
    const options = fields.filter(id => (id !== 'slp' || earth) && (available.has(id) || id === layer))
    if (options.length > 1) return { name, options }
  }
}

export function switchField(state: LayerState, from: ColorMode, to: ColorMode): LayerState {
  if (from === to || !state.layers[from]) return state
  return { layers: { ...state.layers, [from]: 0, [to]: state.layers[from] }, inspectedLayer: to }
}

export function hasMonthlySeries(layer: ColorMode | null, data: MonthlyClimateData | null): layer is MonthlyLayer {
  if (!isMonthlyLayer(layer) || !data || data.months < 2 || data.numCells <= 0) return false
  if (layer === 'windSpeed' || layer === 'winds') return !!monthlyWindVectors(data)
  return data[monthlyLayers[layer].field]?.length === data.months * data.numCells
}

export function hasAnnualWind(mesh: CVTMesh | null) {
  return Boolean(mesh?.cells.some(cell => Number.isFinite(windMagnitude(cell.wind_east_m_s, cell.wind_north_m_s))))
}

export function needsMonth(layer: ColorMode | null, mesh: CVTMesh | null) {
  if (!isMonthlyLayer(layer) || !mesh) return false
  if (layer === 'winds' || layer === 'windSpeed') return !hasAnnualWind(mesh)
  if (layer === 'pressureError') return true
  const key = scalarFields[layer].annual
  return !mesh.cells.some(cell => Number.isFinite(cell[key]))
}

/** A static foreground can coexist with a time-varying vector overlay. */
export function timeTarget(layer: ColorMode | null, winds: boolean, data: MonthlyClimateData | null) {
  if (hasMonthlySeries(layer, data)) return layer
  return winds && hasMonthlySeries('winds', data) ? 'winds' : null
}
