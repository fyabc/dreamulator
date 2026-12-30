/**
 * MapLayerPanel — grouped layer tree with slot semantics.
 *
 * Every layer has a KIND (see helpContent.ts) that defines how it stacks:
 *  - `base`     — opaque canvas, exactly one active (radio, slot:base)
 *  - `thematic` — whole-map coloring over the base, at most one active
 *                 (radio with a "none" option, slot:thematic)
 *  - `fill` / `feature` — freely stackable overlays (eye toggle + opacity
 *                 slider, GIS-style)
 *
 * Groups (地形 / 气候 / 生态 / 文明 / 开发) are thematic UI organisation
 * only; compositing z-order is kind-driven: base → thematic → fill → feature.
 * Each group lists its main layers (radio rows) first and its overlays
 * (eye-toggle + slider rows) right below, so one discipline is one list.
 *
 * The flat `layers: Record<ColorMode, number>` opacity map remains the single
 * source of truth — this panel enforces the slot constraints on change, so
 * downstream (renderer, URL-free state, static mode) is unaffected.
 *
 * Where the active layer's data comes from (terrain product, model grid or
 * smooth picture) is shown and switched by the layer source selector in the
 * top bar (LayerSourceSelect), not here.
 */

import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import MapLayerRadio from './MapLayerRadio'
import AtlasIcon from '../AtlasIcon'
import { SUPPORTED_LANGUAGES } from '../../i18n'
import { filterLayerGroups, type LayerGroup } from './layerSearch'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { ColorMode } from '../../viewers/map/types'
import { LAYER_HELP, LAYER_GROUPS, type LayerHelpEntry } from './helpContent'
import { epsLayerFields } from '../../viewers/map/epsScalarLayers'
import { useEarthReference } from '../../viewers/map/useEarthReference'
import { useDeveloperMode } from '../../stores/devModeStore'
import { useExperimentalStore } from '../../stores/experimentalStore'
import { climateWindowLabel } from './climateTime'
import { isSeasonalClimateLayer, seasonalClimateGroup } from '../../viewers/map/seasonalClimate'
import { mapTopic } from './mapTopics'
import { activeMainLayerId, withClimateVariable } from './layerStateInit'

type LayerOpacities = Record<ColorMode, number>

interface LayerState<Id extends string = ColorMode> {
  layers: Record<Id, number>
  inspectedLayer?: Id | null
}

interface MapLayerPanelProps<Id extends string = ColorMode> {
  state: LayerState<Id>
  onChange: (state: LayerState<Id>) => void
  available?: ReadonlySet<Id>
  temperaturePeriodLabel?: string
  epsPreview?: boolean
  epsKoppenAvailable?: boolean
  windSpeedMonthlyOnly?: boolean
  windParticles?: boolean
  plateMotion?: { enabled: boolean; onChange: (enabled: boolean) => void }
  /** Monthly-climate mode (driven by TimeControl). When on, monthly-capable
   *  layers show a month badge, and monthly-only layers (pressure) are live. */
  monthlyMode?: boolean
  monthlyData?: MonthlyClimateData | null
  monthIndex?: number | null
  /** Called when a monthly-only layer is selected in annual mode, to
   *  auto-enable monthly mode. */
  onMonthlyModeChange?: (mode: boolean) => void
  /** True for the Earth reference world — gates the earth-only diagnostic
   *  layers (ΔT/ΔP vs observed zonal climatology) which are meaningless on
   *  fictional worlds. */
  isEarth: boolean
  /** Optional per-layer replacement for the opacity slider in feature rows. */
  toggleControls?: (id: Id, disabled: boolean) => ReactNode
}

/** A group with its member layers, split by interaction style. */
export type PanelLayer<Id extends string> = Omit<LayerHelpEntry, 'id' | 'detail'> & { id: Id; toggleOnly?: boolean; aliases?: string[] }

/** True when the layer kind participates in a single-slot (radio) UI. */
function isRadioKind(l: Pick<LayerHelpEntry, 'kind'>): boolean {
  return l.kind === 'base' || l.kind === 'thematic'
}

/* ------------------------------------------------------------------ */
/* Inline SVG icons (no icon-library dependency)                       */
/* ------------------------------------------------------------------ */

function EyeOpen() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

function EyeClosed() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7-0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  )
}

/** Collapse chevron — rotates 90° when the group is open. */
function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
         className={`transition-transform duration-150 ${open ? 'rotate-90' : ''}`}>
      <polyline points="9 6 15 12 9 18" />
    </svg>
  )
}

/** Help-circle icon — links to the layer reference in the help page. */
function HelpIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" />
      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  )
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

export default function MapLayerPanel(props: MapLayerPanelProps) {
  const { epsPreview, windSpeedMonthlyOnly, windParticles } = props
  const layer = activeMainLayerId(props.state)
  const catalog = useMemo(() => LAYER_HELP.filter(entry => {
    if (epsPreview) return !isSeasonalClimateLayer(entry.id)
    if (entry.epsOnly) return false
    if (!props.available?.has(entry.id)) return !isSeasonalClimateLayer(entry.id)
    const topic = mapTopic(entry.id, props.available, !!props.isEarth)
    if (!topic) return true
    // Use the actual selected field as the row, so the radio slot and inspector
    // remain in sync when another topic or an independent overlay is selected.
    return entry.id === (topic.options.find(id => id === layer) ?? topic.options[0])
  }).map(entry => {
    const topic = !epsPreview && props.available && mapTopic(entry.id, props.available, !!props.isEarth)
    if (topic) return {
      ...entry, label: `map:topic.${topic.name}`,
      aliases: topic.options.flatMap(id => [id, `help:layer.${id}.label`]),
    }
    const layer = entry
    if (layer.id === 'koppen' && epsPreview) return {
      ...layer, desc: props.epsKoppenAvailable ? 'playground:epsPreview.world.koppenHelp' : 'playground:epsPreview.world.firstKoppen',
    }
    if (epsPreview && layer.id === 'slp') return {
      ...layer, earthOnly: false, label: 'playground:epsPreview.diagnostics.layers.slp',
      desc: 'playground:epsPreview.diagnostics.pressureHelp',
    }
    if (epsPreview && layer.id === 'precipitation') return {
      ...layer, label: 'playground:epsPreview.diagnostics.layers.precipitation',
      desc: 'playground:epsPreview.diagnostics.waterHelp',
    }
    if (epsPreview && layer.id === 'windSpeed') return {
      ...layer, label: 'playground:epsPreview.diagnostics.layers.windSpeed',
    }
    if (layer.id === 'winds' && !windParticles) return {
      ...layer, label: 'help:layer.windDirection.label', desc: 'help:layer.windDirection.desc',
    }
    if (layer.id === 'windSpeed' && !epsPreview) return {
      ...layer, label: 'help:layer.compositeWindSpeed.label', desc: 'help:layer.compositeWindSpeed.desc',
      monthlyOnly: windSpeedMonthlyOnly,
    }
    return layer
  }), [epsPreview, windSpeedMonthlyOnly, windParticles, props.epsKoppenAvailable, props.available, props.isEarth, layer])
  const unavailable = useMemo(() => epsPreview ? new Set<ColorMode>(
    (['koppen', ...Object.keys(epsLayerFields)] as ColorMode[]).filter(layer => !props.available?.has(layer)),
  ) : undefined, [epsPreview, props.available])
  const group = epsPreview && isSeasonalClimateLayer(layer) ? seasonalClimateGroup(layer) : null
  if (!group || !isSeasonalClimateLayer(layer)) return <MapLayerTree {...props} catalog={catalog} unavailable={unavailable} />
  const state = withClimateVariable(props.state, group)
  const onChange = (next: LayerState) => props.onChange(next.layers[group] > 0
    ? { ...withClimateVariable(next, layer), inspectedLayer: next.inspectedLayer === group ? layer : next.inspectedLayer }
    : next)
  return <MapLayerTree {...props} state={state} onChange={onChange} monthlyMode={false} temperaturePeriodLabel={undefined}
    catalog={catalog} unavailable={unavailable} />
}

export function MapLayerTree<Id extends string>({ state, onChange, available, temperaturePeriodLabel, monthlyMode = false,
  monthlyData = null, monthIndex = null, onMonthlyModeChange, isEarth, toggleControls, plateMotion,
  catalog, layerControls, mainControls, groupCatalog = LAYER_GROUPS, expandGroups = false, rowDecor, unavailable }: MapLayerPanelProps<Id> & {
  catalog: readonly PanelLayer<Id>[]; groupCatalog?: readonly { id: string; label: string }[]
  /** Extra controls under the active radio row. */
  layerControls?: (id: Id) => ReactNode
  /** Controls above the groups (the region pack's raster source switch). */
  mainControls?: ReactNode
  /** Start every group open regardless of what is visible. */
  expandGroups?: boolean
  /** Inline decoration after a radio row's label (e.g. a source or status tag). */
  rowDecor?: (id: Id) => ReactNode
  /** Layers that exist but cannot be selected yet: listed and dimmed rather
   *  than hidden, so the user sees what a pending step will consume. */
  unavailable?: ReadonlySet<Id>
}) {
  const { t } = useTranslation('map')
  const panelId = useId()
  /** Remember the last explicit non-zero opacity so toggles can restore it. */
  const lastNonZero = useRef<Record<string, number>>({})

  const monthName = monthlyMode && monthlyData && monthIndex != null
    ? climateWindowLabel(t, monthlyData, monthIndex) : null
  const monthlyValues: Partial<Record<ColorMode, Float32Array>> = {
    temperature: monthlyData?.tMonthly,
    precipitation: monthlyData?.pMonthly,
    pressure: monthlyData?.pressureMonthly,
    pressureError: monthlyData?.pressureMonthly,
    slp: monthlyData?.slpMonthly,
    winds: monthlyData?.windEastMonthly,
    windSpeed: monthlyData?.windEastMonthly,
  }

  /** Small month badge for monthly-capable layers (dimmed with the row). */
  const monthBadge = (l: PanelLayer<Id>, dimmed: boolean) => {
    if (dimmed && !temperaturePeriodLabel) return null
    const label = (l.id === 'temperature' || l.id === 'windSpeed' || l.id === 'precipitation' ||
      (l.id === 'slp' && state.layers[l.id] > 0)) && temperaturePeriodLabel
      ? temperaturePeriodLabel : l.monthlyCapable && monthlyValues[l.id as ColorMode]?.length ? monthName : null
    if (!label) return null
    return <span className={`shrink-0 text-[9px] ${dimmed ? 'text-amber-300/40' : 'text-amber-300/70'}`}>·{label}</span>
  }

  const { enabled: devMode } = useDeveloperMode()
  const diagnostics = devMode && isEarth && catalog.some(layer => layer.devOnly && layer.earthOnly)
  const reference = useEarthReference(diagnostics)
  const ready = reference.isSuccess
  const experimental = useExperimentalStore((s) => s.experimental)
  const groups = useMemo<LayerGroup<PanelLayer<Id>>[]>(
    () =>
      groupCatalog.map((g) => {
        const members = catalog.filter(
          (l) =>
            l.group === g.id &&
            (!l.devOnly || (devMode && (!l.earthOnly || ready))) &&
            (!l.experimentalOnly || experimental) &&
            (!l.earthOnly || isEarth) &&
            (!available || available.has(l.id) || unavailable?.has(l.id)),
        )
        return {
          ...g,
          radioMembers: members.filter(isRadioKind),
          toggleMembers: members.filter((l) => !isRadioKind(l)),
        }
      }).filter((g) => g.radioMembers.length > 0 || g.toggleMembers.length > 0),
    [catalog, groupCatalog, devMode, ready, experimental, isEarth, available, unavailable],
  )

  const searchInput = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const term = query.trim()
  const results = useMemo(() => filterLayerGroups(groups, term,
    key => SUPPORTED_LANGUAGES.map(({ code }) => t(key, { lng: code }))), [groups, term, t])

  const opacityOf = useCallback(
    (l: PanelLayer<Id>) => available && !available.has(l.id) ? 0 : state.layers[l.id] ?? l.defaultOpacity,
    [state.layers, available],
  )

  /**
   * Apply an opacity patch enforcing slot constraints: turning ON a
   * base/thematic layer turns OFF every other layer of the same kind.
   * fill/feature layers are unconstrained.
   */
  const applyPatch = useCallback(
    (patch: Partial<Record<Id, number>>) => {
      const next: Record<Id, number> = { ...state.layers, ...patch }
      const ids = Object.keys(patch) as Id[]
      for (const id of ids) {
        const v = patch[id]
        if (!v || v <= 0) continue
        const entry = catalog.find((l) => l.id === id)
        if (!entry || !isRadioKind(entry)) continue
        for (const other of catalog) {
          if (other.kind === entry.kind && other.id !== id) {
            next[other.id] = 0
          }
        }
      }
      const selected = ids.filter(layer => (patch[layer] ?? 0) > 0)
      onChange({ layers: next, inspectedLayer: selected[selected.length - 1] ?? state.inspectedLayer })
    },
    [catalog, state.layers, state.inspectedLayer, onChange],
  )

  // A search temporarily opens matching groups without overwriting manual folds.
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [searchFolded, setSearchFolded] = useState<Record<string, boolean>>({})
  const updateQuery = (value: string) => {
    setQuery(value)
    setSearchFolded({})
  }
  const clearSearch = () => {
    updateQuery('')
    searchInput.current?.focus()
  }

  /** Select a base/thematic layer into its slot. */
  const selectSlotLayer = useCallback(
    (l: PanelLayer<Id>) => {
      // Monthly-only layers (pressure anomaly) have no annual counterpart —
      // selecting one while in annual mode auto-enables monthly mode.
      if (l.monthlyOnly && !monthlyMode) onMonthlyModeChange?.(true)
      const op = l.defaultOpacity > 0 ? l.defaultOpacity : l.kind === 'base' ? 1 : 0.85
      applyPatch({ [l.id]: op } as Partial<Record<Id, number>>)
    },
    [applyPatch, monthlyMode, onMonthlyModeChange],
  )

  const setLayerOpacity = useCallback(
    (id: Id, v: number) => {
      if (v > 0) lastNonZero.current[id] = v
      applyPatch({ [id]: v } as Partial<Record<Id, number>>)
    },
    [applyPatch],
  )

  /** Turn a layer off or restore its opacity. Toggle-only layers use a fixed opacity. */
  const toggleLayer = useCallback(
    (l: PanelLayer<Id>) => {
      const cur = state.layers[l.id] ?? l.defaultOpacity
      const fallback = l.defaultOpacity > 0 ? l.defaultOpacity : 0.8
      const next = cur > 0 ? 0 : l.toggleOnly ? fallback : (lastNonZero.current[l.id] ?? fallback)
      setLayerOpacity(l.id, next)
    },
    [state.layers, setLayerOpacity],
  )

  return (
    <div className="space-y-2">
      {mainControls}
      {diagnostics && reference.isError && (
        <p role="status" className="text-xs text-amber-300">
          {t('earthReferenceFailed')}{' '}
          <button type="button" className="underline" onClick={() => void reference.refetch()}>{t('common:action.retry')}</button>
        </p>
      )}
      <div className="sticky top-0 z-10 bg-space-panel pb-1">
        <AtlasIcon name="search" className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-[60%] text-space-muted" />
        <input type="search" ref={searchInput} value={query} autoComplete="off"
          aria-label={t('panel.search')} placeholder={t('panel.search')}
          className="atlas-field w-full !pl-8 !pr-8 text-base lg:!min-h-8 lg:text-xs [&::-webkit-search-cancel-button]:hidden"
          onChange={event => updateQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return
            event.stopPropagation()
            event.preventDefault()
            clearSearch()
          }} />
        {query && <button type="button" onClick={clearSearch} aria-label={t('panel.clearSearch')}
          className="absolute inset-y-0 right-0 mb-1 grid w-9 place-items-center rounded text-gray-400 hover:text-neon-cyan lg:w-8">
          <AtlasIcon name="close" className="size-4" />
        </button>}
      </div>

      {term && !results.length && (
        <p role="status" className="py-2 text-sm text-gray-400">{t('panel.noMatches')}</p>
      )}
      {results.map(g => {
        const members = [...g.radioMembers, ...g.toggleMembers]
        const active = members.find(l => opacityOf(l) > 0)
        const open = term ? !searchFolded[g.id] : !(folded[g.id] ?? (!expandGroups && !active))
        const setCollapsed = term ? setSearchFolded : setFolded
        return (
          <section key={g.id}>
            <div className="flex items-center gap-1 select-none">
              <button
                type="button"
                data-tutorial-anchor={`layer-group-${g.id}`}
                aria-expanded={open}
                title={open ? t('panel.collapse') : t('panel.expand')}
                onClick={() => setCollapsed(prev => ({ ...prev, [g.id]: open }))}
                className="flex min-h-10 min-w-0 flex-1 items-center gap-1.5 rounded text-left text-sm font-medium text-gray-200 hover:text-neon-cyan lg:min-h-6"
              >
                <Chevron open={open} />
                <span className="min-w-0 flex-1">{t(g.label)}</span>
                {!open && active
                  ? <span className="max-w-[45%] truncate text-[11px] text-neon-cyan">{t(active.label)}</span>
                  : <span className="text-[11px] tabular-nums text-space-muted" aria-hidden="true">{members.length}</span>}
              </button>
              {groupCatalog === LAYER_GROUPS && (
                <Link
                  to={`/help#map-${g.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="grid size-9 place-items-center rounded text-space-muted hover:text-neon-cyan lg:size-5"
                  title={t('panel.layerHelp', { label: t(g.label) })}
                  onClick={(e) => e.stopPropagation()}
                >
                  <HelpIcon />
                </Link>
              )}
            </div>

            {open && (
              <div className="mt-1 ml-[5px] space-y-1 border-l border-space-border pl-2">
                {/* Radio rows (thematic slots). */}
                {g.radioMembers.map((l) => {
                  const active = opacityOf(l) > 0
                  const missing = available != null && !available.has(l.id)
                  // Monthly-only layers (pressure) are dimmed in annual mode —
                  // still selectable, and selecting one auto-enables monthly.
                  const dimmed = l.monthlyOnly && !monthlyMode
                  return (
                    <div key={l.id} data-tutorial-anchor={`layer-${l.id}`}><MapLayerRadio name={`${panelId}-${l.kind}`} checked={active} disabled={missing}
                      title={missing && !unavailable?.has(l.id) ? t('panel.layerUnavailable') : t(l.desc)} label={t(l.label)} dimmed={dimmed}
                      onChange={() => selectSlotLayer(l)} onClick={() => { if (active) onChange({ ...state, inspectedLayer: l.id }) }}>
                      {monthBadge(l, dimmed || !active)}
                      {rowDecor?.(l.id)}
                    </MapLayerRadio>{active && layerControls?.(l.id)}</div>
                  )
                })}

                {/* Fill and feature overlays. */}
                {g.toggleMembers.map((l) => {
                  const op = opacityOf(l)
                  const missing = available != null && !available.has(l.id)
                  const pct = Math.round(op * 100)
                  const visible = op > 0
                  // Track last non-zero for restore (matches original behaviour).
                  if (visible && !l.toggleOnly) lastNonZero.current[l.id] = op
                  const customControl = toggleControls?.(l.id, missing) ?? null
                  return (
                    <div key={l.id} data-tutorial-anchor={`layer-${l.id}`} className={`${missing ? 'opacity-50' : ''}`}>
                      <div className="flex items-center gap-1.5"
                        title={missing ? t('panel.layerUnavailable') : t(l.desc)}>
                        <button
                          type="button"
                          disabled={missing}
                          onClick={() => toggleLayer(l)}
                          title={missing ? t('panel.layerUnavailable') : t(l.desc)}
                          aria-label={visible ? t('panel.hideLayer', { label: t(l.label) }) : t('panel.showLayer', { label: t(l.label) })}
                          aria-pressed={visible}
                          className={`inline-flex min-h-9 min-w-0 items-center gap-1.5 rounded text-left text-xs transition-colors lg:min-h-5 [&>svg]:shrink-0 ${
                            visible
                              ? 'text-neon-cyan hover:text-white hover:bg-neon-cyan/20'
                              : 'text-gray-400 hover:text-white hover:bg-gray-700/50'
                          }`}
                        >
                          {visible ? <EyeOpen /> : <EyeClosed />}
                          <span>{t(l.label)}</span>
                        </button>
                        {monthBadge(l, !visible)}
                        {!customControl && !l.toggleOnly && <>
                          <input
                            type="range"
                            min="0"
                            max="100"
                            value={pct}
                            disabled={missing}
                            onChange={(e) => setLayerOpacity(l.id, parseInt(e.target.value) / 100)}
                            className="min-w-9 flex-1 h-1 accent-neon-cyan cursor-pointer"
                            title={t(l.desc)}
                            aria-label={t('panel.opacity', { label: t(l.label) })}
                          />
                          <span className={`shrink-0 w-8 text-right text-[10px] font-mono tabular-nums ${
                            visible ? 'text-neon-cyan' : 'text-gray-400'
                          }`}>{pct}%</span>
                        </>}
                      </div>
                      {visible && l.id === 'plates' && plateMotion && (
                        <label className="ml-5 mt-1 flex items-center gap-1.5 text-xs text-gray-300 cursor-pointer">
                          <input type="checkbox" className="accent-neon-cyan" disabled={missing}
                            checked={plateMotion.enabled} onChange={e => plateMotion.onChange(e.target.checked)} />
                          {t('layer.plateMotion')}
                        </label>
                      )}
                      {customControl && <div className="mt-1 ml-5">{customControl}</div>}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}

export type { LayerState, LayerOpacities }
