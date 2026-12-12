import { useTranslation } from 'react-i18next'
import { MapLayerTree, type PanelLayer } from '../../components/map/MapLayerPanel'
import {
  regionFieldLabel, regionFields, regionInputRoles, regionPackBaseLayers,
  type RegionFieldLayer, type RegionPackBaseLayer, type RegionRasterSource,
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

type RegionLayerId = RegionPackBaseLayer | 'graticule' | 'rivers' | 'tileGrid' | 'tierCoverage'
const terrainOnly: ReadonlySet<RegionPackBaseLayer> = new Set(['mapElevation'])
// Groups follow the refinement pipeline: what the map shows, what TD reads,
// what the hydrology step reads, and the reference overlays.
const groups = [
  { id: 'terrain', label: 'packs.inputs.mapElevation' },
  { id: 'conditions', label: 'packs.inputs.conditions' },
  { id: 'hydrology', label: 'packs.inputs.hydrology' },
  { id: 'reference', label: 'packs.conditions.reference' },
]
const catalog: readonly PanelLayer<RegionLayerId>[] = [
  ...regionPackBaseLayers.map(id => ({ id, label: id === 'mapElevation' ? 'packs.conditions.map' : regionFieldLabel(id),
    desc: `packs.conditions.hint.${id}`, kind: 'thematic' as const,
    group: id === 'mapElevation' ? 'terrain' : regionInputRoles[id as RegionFieldLayer].role === 'hydrology' ? 'hydrology' : 'conditions',
    defaultOpacity: 1 })),
  { id: 'rivers', label: 'packs.layers.rivers', desc: 'packs.layers.regionalRivers', kind: 'feature', group: 'hydrology', defaultOpacity: 1 },
  { id: 'graticule', label: 'packs.graticule', desc: 'packs.hint.graticule', kind: 'feature', group: 'reference', defaultOpacity: 1 },
  { id: 'tileGrid', label: 'packs.repo.tileGrid', desc: 'packs.repo.tileGridHint', kind: 'feature', group: 'reference', defaultOpacity: 0.85 },
  { id: 'tierCoverage', label: 'packs.repo.tierCoverage', desc: 'packs.repo.tierCoverageHint', kind: 'feature', group: 'reference', defaultOpacity: 0.7 },
]

/** Small source/status tag after a row label: where the input comes from. */
function SourceTag({ note, warn }: { note: string; warn?: boolean }) {
  return <span className={`ml-1 shrink-0 text-[9px] ${warn ? 'text-amber-300/80' : 'text-gray-500'}`}>· {note}</span>
}

export default function RegionLayerPanel({ availableBase = terrainOnly, value = 'mapElevation', onSelect, compare, graticule, tileGrid, tierCoverage, rivers, conditions, rasterSize, notice, notes }: {
  availableBase?: ReadonlySet<RegionPackBaseLayer>; value?: RegionPackBaseLayer; onSelect?: (id: RegionPackBaseLayer) => void
  compare?: { original: boolean; onChange: (original: boolean) => void }
  graticule?: Overlay
  tileGrid?: Overlay
  tierCoverage?: Overlay
  rivers?: Overlay
  conditions?: { source: RegionRasterSource; choices: readonly RegionRasterSource[]; onChange: (source: RegionRasterSource) => void }
  rasterSize?: string
  notice?: 'elevationOnly' | 'missingGrid'
  /** Source and status of each input; omitted falls back to plain labels. */
  notes?: RegionInputNotes
}) {
  const { t } = useTranslation('map')
  const available = new Set<RegionLayerId>(availableBase)
  if (graticule) available.add('graticule')
  if (tileGrid) available.add('tileGrid')
  if (tierCoverage) available.add('tierCoverage')
  if (rivers && !rivers.disabled) available.add('rivers')
  // Pending inputs stay out of `available`: MapLayerTree dims missing rows and
  // refuses selection, which is exactly the "exists but not previewable" state.
  const pending = new Set<RegionFieldLayer>(notes?.pending ?? [])
  const layers = Object.fromEntries(catalog.map(layer => [layer.id, Number(layer.id === value)])) as Record<RegionLayerId, number>
  if (graticule) layers.graticule = graticule.opacity
  if (tileGrid) layers.tileGrid = tileGrid.opacity
  if (tierCoverage) layers.tierCoverage = tierCoverage.opacity
  if (rivers) layers.rivers = rivers.opacity
  const legend = value === 'mapElevation' ? null : regionFields[value]
  const grid = conditions?.source === 'grid'
  const visibleCatalog = grid
    ? catalog.map(layer => layer.id === 'temperature' ? { ...layer, label: regionFieldLabel('temperature', 'grid') } : layer)
    : catalog

  const sourceNote = (id: RegionFieldLayer): { note: string; warn?: boolean } => {
    if (pending.has(id)) return { note: t('packs.inputs.pendingHint') }
    const { role, origin } = regionInputRoles[id]
    if (origin === 'elevation') return { note: notes?.elevationTier ?? t('packs.inputs.origin.mesh') }
    if (origin === 'derived') return { note: t('packs.inputs.origin.runoff'), warn: notes?.runoffFallback }
    // Climate conditions: solved on the model grid, shown either as the
    // regional source (surface temperature) or as TD's coarse grid (sea level).
    return grid && role === 'condition'
      ? { note: t('packs.inputs.origin.tdGrid', { size: notes?.gridSize ?? '?' }) }
      : { note: notes?.meshCells ? t('packs.inputs.origin.meshCells', { cells: notes.meshCells }) : t('packs.inputs.origin.mesh') }
  }
  const tag = (id: RegionPackBaseLayer) => id !== 'mapElevation'
    ? <SourceTag {...sourceNote(id)} /> : notes?.elevationTier ? <SourceTag note={notes.elevationTier} /> : null

  return <div className="space-y-2">
    <MapLayerTree catalog={visibleCatalog} groupCatalog={groups} available={available} state={{ layers }} isEarth={false} expandGroups
      rowDecor={id => (regionPackBaseLayers as readonly string[]).includes(id) ? tag(id as RegionPackBaseLayer) : null}
      unavailable={pending}
      mainControls={<>
        {conditions && <div role="group" aria-label={t('packs.inputs.viewTitle')} title={t('packs.inputs.viewHint')}
          className="flex rounded-md border border-space-border">
        {(['source', 'grid'] as const).map(source => <button key={source} type="button" aria-pressed={conditions.source === source}
          disabled={!conditions.choices.includes(source)} onClick={() => conditions.onChange(source)}
          className="min-h-10 flex-1 px-1.5 py-1.5 text-[11px] text-gray-400 first:rounded-l-md first:border-r first:border-space-border last:rounded-r-md hover:text-gray-100 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-neon-cyan disabled:opacity-45 aria-pressed:bg-neon-cyan/15 aria-pressed:text-gray-100 lg:min-h-7">
          {t(`packs.inputs.${source}`)}
        </button>)}
        </div>}
        {notice && <p className="rounded border border-space-border px-2 py-1.5 text-[11px] leading-relaxed text-gray-400">{t(`packs.conditions.${notice}`)}</p>}
      </>}
      onChange={({ layers: next }) => {
        const selected = regionPackBaseLayers.find(id => availableBase.has(id) && next[id] > 0)
        if (selected && selected !== value) onSelect?.(selected)
        if (graticule && next.graticule !== graticule.opacity) graticule.onChange(next.graticule)
        if (tileGrid && next.tileGrid !== tileGrid.opacity) tileGrid.onChange(next.tileGrid)
        if (tierCoverage && next.tierCoverage !== tierCoverage.opacity) tierCoverage.onChange(next.tierCoverage)
        if (rivers && !rivers.disabled && next.rivers !== rivers.opacity) rivers.onChange(next.rivers)
      }} layerControls={id => id === value && <div className="mt-2 ml-[18px] space-y-2">
        {legend && rasterSize && <div className="space-y-1 text-[10px] tabular-nums text-gray-400">
          <p>{rasterSize}</p>
          <div className="h-1.5 rounded" aria-hidden="true" style={{ background: `linear-gradient(to right, ${legend.colors.join(', ')})` }} />
          <div className="flex justify-between"><span>{legend.range[0]}</span><span>{legend.range[1]} {legend.unit}</span></div>
        </div>}
        {id === 'mapElevation' && compare && <div role="group" aria-label={t('packs.refinement.compare')}
        className="flex rounded border border-space-border bg-space-bg p-0.5">
        {([true, false] as const).map(original => <button key={String(original)} type="button" aria-pressed={compare.original === original}
          onClick={() => compare.onChange(original)}
          className="min-h-10 flex-1 rounded px-1.5 text-[11px] text-gray-400 hover:text-white aria-pressed:bg-space-surface aria-pressed:text-neon-cyan lg:min-h-7">
          {t(original ? 'packs.refinement.original' : 'packs.refinement.adopted')}
        </button>)}
        </div>}
      </div>} />
  </div>
}
