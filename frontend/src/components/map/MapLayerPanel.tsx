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
import MapLayerRadio from './MapLayerRadio'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { ColorMode } from '../../viewers/map/types'
import { LAYER_HELP, LAYER_GROUPS, type LayerHelpEntry } from './helpContent'
import { epsLayerFields } from '../../viewers/map/epsScalarLayers'
import { useDeveloperMode } from '../../stores/devModeStore'
import { useExperimentalStore } from '../../stores/experimentalStore'
import { climateWindowLabel } from './climateTime'
import { isSeasonalClimateLayer, seasonalClimateGroup } from '../../viewers/map/seasonalClimate'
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
export type PanelLayer<Id extends string> = Omit<LayerHelpEntry, 'id' | 'detail'> & { id: Id; toggleOnly?: boolean }

interface LayerGroup<Id extends string> {
  id: string
  label: string
  /** base + thematic members (radio rows). */
  radioMembers: PanelLayer<Id>[]
  /** fill + feature members (eye toggle + slider rows). */
  toggleMembers: PanelLayer<Id>[]
}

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
  const catalog = useMemo(() => LAYER_HELP.filter(layer => !isSeasonalClimateLayer(layer.id) && (epsPreview || !layer.epsOnly)).map(layer => {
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
  }), [epsPreview, windSpeedMonthlyOnly, windParticles, props.epsKoppenAvailable])
  const unavailable = useMemo(() => epsPreview ? new Set<ColorMode>(
    (['koppen', ...Object.keys(epsLayerFields)] as ColorMode[]).filter(layer => !props.available?.has(layer)),
  ) : undefined, [epsPreview, props.available])
  const layer = activeMainLayerId(props.state)
  const group = isSeasonalClimateLayer(layer) ? seasonalClimateGroup(layer) : null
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
    const label = (l.id === 'temperature' || l.id === 'windSpeed' || l.id === 'precipitation' ||
      (l.id === 'slp' && state.layers[l.id] > 0)) && temperaturePeriodLabel
      ? temperaturePeriodLabel : l.monthlyCapable && monthlyValues[l.id as ColorMode]?.length ? monthName : null
    if (!label) return null
    return <span className={`shrink-0 text-[9px] ${dimmed ? 'text-amber-300/40' : 'text-amber-300/70'}`}>·{label}</span>
  }

  const { enabled: devMode } = useDeveloperMode()
  const experimental = useExperimentalStore((s) => s.experimental)
  const groups = useMemo<LayerGroup<Id>[]>(
    () =>
      groupCatalog.map((g) => {
        const members = catalog.filter(
          (l) =>
            l.group === g.id &&
            (!l.devOnly || devMode) &&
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
    [catalog, groupCatalog, devMode, experimental, isEarth, available, unavailable],
  )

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

  /** Groups the user has folded or unfolded by hand. */
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  /** Groups with nothing visible start collapsed; the rest start open.  The
   *  start state follows visibility until the user toggles a group, because a
   *  group only appears once its data loads and would otherwise miss the
   *  initial pass. */
  const isCollapsed = useCallback(
    (g: LayerGroup<Id>) => folded[g.id] ?? (!expandGroups && ![...g.radioMembers, ...g.toggleMembers].some((l) => opacityOf(l) > 0)),
    [folded, expandGroups, opacityOf],
  )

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

  const toggleCollapse = useCallback(
    (g: LayerGroup<Id>) => setFolded((f) => ({ ...f, [g.id]: !isCollapsed(g) })),
    [isCollapsed],
  )

  /** One-line summary for group headers (active main layer or 无). */
  const radioSummary = (g: LayerGroup<Id>): string => {
    const active = g.radioMembers.find((l) => opacityOf(l) > 0)
    return active ? t(active.label) : t('panel.none')
  }

  return (
    <div className="space-y-3">
      {mainControls}
      {groups.map((g) => {
        const open = !isCollapsed(g)
        return (
          <section key={g.id}>
            <div className="flex items-center gap-1 select-none">
              <button
                type="button"
                onClick={() => toggleCollapse(g)}
                aria-expanded={open}
                className="p-0.5 text-gray-500 hover:text-gray-300"
                title={open ? t('panel.collapse') : t('panel.expand')}
              >
                <Chevron open={open} />
              </button>
              <button
                type="button"
                data-tutorial-anchor={`layer-group-${g.id}`}
                onClick={() => toggleCollapse(g)}
                className="flex-1 text-left text-sm text-gray-300 hover:text-white"
              >
                {t(g.label)}
              </button>
              {groupCatalog === LAYER_GROUPS && g.radioMembers.length > 0 && g.radioMembers.every((l) => l.kind === 'thematic') && (
                <a
                  href={`/help#map-${g.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="p-0.5 text-gray-500 hover:text-neon-cyan"
                  title={t('panel.layerHelp', { label: t(g.label) })}
                  onClick={(e) => e.stopPropagation()}
                >
                  <HelpIcon />
                </a>
              )}
              {g.radioMembers.length > 0 && (
                <span className="text-[10px] text-gray-600 truncate max-w-[72px]">
                  {radioSummary(g)}
                </span>
              )}
            </div>

            {open && (
              <div className="mt-1.5 ml-[7px] pl-2.5 border-l border-gray-800 space-y-1.5">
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
                          className={`shrink-0 p-0.5 rounded transition-colors ${
                            visible
                              ? 'text-neon-cyan hover:text-white hover:bg-neon-cyan/20'
                              : 'text-gray-600 hover:text-gray-400 hover:bg-gray-700/50'
                          }`}
                        >
                          {visible ? <EyeOpen /> : <EyeClosed />}
                        </button>
                        <span className={`${l.toggleOnly ? 'min-w-0' : 'shrink-0 whitespace-nowrap'} text-xs ${visible ? 'text-gray-300' : 'text-gray-500'}`}>
                          {t(l.label)}
                        </span>
                        {monthBadge(l, !visible)}
                        {!customControl && !l.toggleOnly && <>
                          <input
                            type="range"
                            min="0"
                            max="100"
                            value={pct}
                            disabled={missing}
                            onChange={(e) => setLayerOpacity(l.id, parseInt(e.target.value) / 100)}
                            className="flex-1 min-w-0 h-1 accent-neon-cyan cursor-pointer"
                            title={t(l.desc)}
                            aria-label={t('panel.opacity', { label: t(l.label) })}
                          />
                          <span className={`shrink-0 w-8 text-right text-[10px] font-mono tabular-nums ${
                            visible ? 'text-neon-cyan' : 'text-gray-600'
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
