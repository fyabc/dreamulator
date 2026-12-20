import { useTranslation } from 'react-i18next'
import { MapLayerTree, type PanelLayer } from '../../components/map/MapLayerPanel'
import SettlementLayerControls from '../../components/map/SettlementLayerControls'
import RegionElevationLegend from './RegionElevationLegend'
import type { ElevationRaster } from './elevationRaster'
import {
  regionFieldLabel, regionFields, regionFieldLayers, regionInputRoles, regionPackBaseLayers,
  type RegionFieldLayer, type RegionPackBaseLayer,
} from './regionPackLayers'

interface Overlay {
  opacity: number
  onChange: (opacity: number) => void
  disabled?: boolean
}

/** What the panel can say about one refinement input of the current region. */
export interface RegionInputNotes {
  /** Resolution tier of the elevation the region was cut from (truth 8K, exchange 4K). */
  elevationTier?: string | null
  /** Cells of the model grid the climate fields were solved on. */
  meshCells?: number | null
  /** Side length of the coarse TD condition grid, when one is recorded. */
  gridSize?: number | null
  /** The pack has no monthly climate: hydrology fell back to precipitation weights. */
  runoffFallback?: boolean
  /**
   * Inputs that exist in the world but cannot be previewed yet (no refinement
   * result to read them from).  They are listed as unavailable rows so the
   * user sees what refinement will consume before starting it.
   */
  pending?: readonly RegionFieldLayer[]
}

type RegionLayerId = RegionPackBaseLayer | 'graticule' | 'rivers' | 'tileGrid' | 'tierCoverage' | 'settlements'
const terrainOnly: ReadonlySet<RegionPackBaseLayer> = new Set(['mapElevation'])
// Groups follow the refinement pipeline: what the map shows, what TD reads,
// what the hydrology step reads, and the reference overlays.
const groups = [
  { id: 'terrain', label: 'packs.inputs.mapElevation' },
  { id: 'conditions', label: 'packs.inputs.conditions' },
  { id: 'hydrology', label: 'packs.inputs.hydrology' },
  { id: 'settlements', label: 'packs.layers.civilization' },
  { id: 'reference', label: 'packs.conditions.reference' },
]
const catalog: readonly PanelLayer<RegionLayerId>[] = [
  ...regionPackBaseLayers.map(id => ({ id, label: id === 'mapElevation' ? 'packs.conditions.map' : regionFieldLabel(id),
    desc: `packs.conditions.hint.${id}`, kind: 'thematic' as const,
    group: id === 'mapElevation' ? 'terrain' : regionInputRoles[id as RegionFieldLayer].role === 'hydrology' ? 'hydrology' : 'conditions',
    defaultOpacity: 1 })),
  { id: 'rivers', label: 'packs.layers.rivers', desc: 'packs.layers.regionalRivers', kind: 'feature', group: 'hydrology', defaultOpacity: 1 },
  { id: 'graticule', label: 'packs.graticule', desc: 'packs.hint.graticule', kind: 'feature', group: 'reference', defaultOpacity: 1 },
  { id: 'tileGrid', label: 'packs.repo.tileGrid', desc: 'packs.repo.tileGridHint', kind: 'feature', group: 'reference', defaultOpacity: 0.85, toggleOnly: true },
  { id: 'tierCoverage', label: 'packs.repo.tierCoverage', desc: 'packs.repo.tierCoverageHint', kind: 'feature', group: 'reference', defaultOpacity: 0.7, toggleOnly: true },
  { id: 'settlements', label: 'packs.layers.settlements', desc: 'packs.layers.settlementsHint', kind: 'feature', group: 'settlements', defaultOpacity: 1 },
]

export default function RegionLayerPanel({ availableBase = terrainOnly, value = 'mapElevation', onSelect, graticule, tileGrid, tierCoverage, rivers, settlements, notice, notes, conditionsEnabled = true }: {
  availableBase?: ReadonlySet<RegionPackBaseLayer>; value?: RegionPackBaseLayer; onSelect?: (id: RegionPackBaseLayer) => void
  graticule?: Overlay
  tileGrid?: Overlay
  tierCoverage?: Overlay
  rivers?: Overlay
  settlements?: Overlay
  notice?: 'elevationOnly' | 'missingGrid'
  /** Source and status of each input; omitted falls back to plain labels. */
  notes?: RegionInputNotes
  /** TD input rows are only selectable while a conditioning tier is active. */
  conditionsEnabled?: boolean
}) {
  const { t } = useTranslation('map')
  const available = new Set<RegionLayerId>(availableBase)
  if (!conditionsEnabled) {
    for (const layer of regionFieldLayers) available.delete(layer)
  }
  if (graticule) available.add('graticule')
  if (tileGrid) available.add('tileGrid')
  if (tierCoverage) available.add('tierCoverage')
  if (rivers && !rivers.disabled) available.add('rivers')
  if (settlements && !settlements.disabled) available.add('settlements')
  // Pending inputs stay out of `available`: MapLayerTree dims missing rows and
  // refuses selection, which is exactly the "exists but not previewable" state.
  const pending = new Set<RegionFieldLayer>(notes?.pending ?? [])
  const layers = Object.fromEntries(catalog.map(layer => [layer.id, Number(layer.id === value)])) as Record<RegionLayerId, number>
  if (graticule) layers.graticule = graticule.opacity
  if (tileGrid) layers.tileGrid = tileGrid.opacity
  if (tierCoverage) layers.tierCoverage = tierCoverage.opacity
  if (rivers) layers.rivers = rivers.opacity
  if (settlements) layers.settlements = settlements.opacity
  // The top bar's tier switch decides the conditioning grid; the panel always
  // names the sea-level temperature variant the TD input uses.
  const visibleCatalog = catalog.map(layer => layer.id === 'temperature'
    ? { ...layer, label: regionFieldLabel('temperature', 'grid') } : layer)

  return <div className="space-y-2">
    <MapLayerTree catalog={visibleCatalog} groupCatalog={groups} available={available} state={{ layers }} isEarth={false} expandGroups
      unavailable={pending}
      toggleControls={(id, disabled) => id === 'settlements' ? <SettlementLayerControls disabled={disabled} /> : null}
      mainControls={notice
        ? <p className="rounded border border-space-border px-2 py-1.5 text-[11px] leading-relaxed text-gray-400">{t(`packs.conditions.${notice}`)}</p>
        : undefined}
      onChange={({ layers: next }) => {
        const selected = regionPackBaseLayers.find(id => availableBase.has(id) && next[id] > 0)
        if (selected && selected !== value) onSelect?.(selected)
        if (graticule && next.graticule !== graticule.opacity) graticule.onChange(next.graticule)
        if (tileGrid && next.tileGrid !== tileGrid.opacity) tileGrid.onChange(next.tileGrid)
        if (tierCoverage && next.tierCoverage !== tierCoverage.opacity) tierCoverage.onChange(next.tierCoverage)
        if (rivers && !rivers.disabled && next.rivers !== rivers.opacity) rivers.onChange(next.rivers)
        if (settlements && !settlements.disabled && next.settlements !== settlements.opacity) settlements.onChange(next.settlements)
      }} />
  </div>
}

/** Colour scale of a condition layer, shown in the status bar instead of the
 *  panel. Elevation reuses the base map's global palette so the legend always
 *  describes the same hypsometric scale as the picture and its surround. */
export function RegionFieldLegend({ layer, raster, palette }: {
  layer: RegionFieldLayer; raster?: ElevationRaster; palette?: { min: number; max: number; sea: number }
}) {
  if (layer === 'terrain') {
    let min = palette?.min
    let max = palette?.max
    if ((min === undefined || max === undefined) && raster) {
      let lo = Infinity
      let hi = -Infinity
      for (const value of raster.values) {
        if (!Number.isFinite(value)) continue
        if (value < lo) lo = value
        if (value > hi) hi = value
      }
      if (Number.isFinite(lo)) { min = lo; max = hi }
    }
    if (min !== undefined && max !== undefined) {
      return <RegionElevationLegend min={min} max={max} sea={palette?.sea ?? 0} />
    }
  }
  const legend = regionFields[layer]
  return <span className="flex items-center gap-1.5 text-[10px] tabular-nums text-gray-400">
    <span className="h-1.5 w-16 rounded" aria-hidden="true"
      style={{ background: `linear-gradient(to right, ${legend.colors.join(', ')})` }} />
    <span>{legend.range[0]}…{legend.range[1]} {legend.unit}</span>
  </span>
}
