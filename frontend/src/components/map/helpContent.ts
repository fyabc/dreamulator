/**
 * Single source of truth for map help content.
 *
 * Layer descriptions, control shortcuts, and concept explanations are defined
 * here (as i18n keys under the `help` namespace) and imported by both the UI
 * layer panel and the HelpPage. All keys use the absolute `help:` prefix so any
 * consumer can resolve them regardless of its own namespace.
 *
 * When adding a new layer or feature, update this file — the UI and help docs
 * stay in sync automatically.
 */

import type { ColorMode } from '../../viewers/map/types'
import type { EpsOnlyLayer } from '../../viewers/map/epsScalarLayers'
import { experimentalFeaturesAvailable } from '../../api/mode'

/** Minimal translation function shape (matches i18next's `t`). */
type TFunc = (key: string, options?: Record<string, unknown>) => string

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

/**
 * Layer taxonomy — mirrors the slot-based compositing model (§3.1):
 *
 *   Slot 1  base     底图     exactly 1 active (radio), opaque canvas
 *   Slot 2  thematic  专题着色   0 or 1 active (radio), alpha-blended over base
 *   Slot 3  fill      分类填充   0..N (stackable), semi-transparent cell-fill
 *   Slot 4  feature   特征标注   0..N (stackable), always on top
 *
 * Groups below are UI organisation only.  Azgaar, Paradox, and Gleba all follow
 * the same pattern: ONE "map mode" (our thematic slot) active at a time, plus
 * optional overlays.
 */
export type LayerKind = 'base' | 'thematic' | 'fill' | 'feature'

/** UI layer groups (organisation only — not compositing order). */
export const LAYER_GROUPS: { id: string; label: string; icon: string }[] = [
  { id: 'imagery', label: 'help:layerGroup.imagery', icon: '🛰️' },
  { id: 'terrain', label: 'help:layerGroup.terrain', icon: '⛰️' },
  { id: 'water', label: 'help:layerGroup.water', icon: '💧' },
  { id: 'climate', label: 'help:layerGroup.climate', icon: '🌦️' },
  { id: 'ecology', label: 'help:layerGroup.ecology', icon: '🌿' },
  { id: 'civilization', label: 'help:layerGroup.civilization', icon: '🏛️' },
  { id: 'dev', label: 'help:layerGroup.dev', icon: '🧪' },
]

export interface LayerHelpEntry {
  id: ColorMode
  label: string
  desc: string         // one-liner for tooltip / slider (i18n key)
  detail: string       // full description for help panel (i18n key)
  defaultOpacity: number
  kind: LayerKind
  /** Group id from LAYER_GROUPS. */
  group: string
  /** Layer varies month-to-month (temperature/precipitation/pressure/wind). */
  monthlyCapable?: boolean
  /** Layer exists only in monthly mode — no annual counterpart (e.g. pressure
   *  anomaly, whose annual-mean ΔP ≈ 0). Selecting it auto-enables monthly. */
  monthlyOnly?: boolean
  /** Diagnostic layer for engine authors, hidden unless developer mode is on
   *  (e.g. the ΔT/ΔP error heatmaps vs ERA5/GPCP). */
  devOnly?: boolean
  /** Experimental layer — hidden unless the experimental-features toggle is
   *  on (the UCC climate layer, still under development). */
  experimentalOnly?: boolean
  /** Earth-only diagnostic — the ΔT/ΔP heatmaps diff against Earth's observed
   *  zonal climatology, so they are meaningless on fictional worlds.  Hidden
   *  on every non-Earth world regardless of developer mode. */
  earthOnly?: boolean
  epsOnly?: boolean
}

function epsLayerHelp(id: EpsOnlyLayer): LayerHelpEntry {
  return { id, label: `playground:epsPreview.diagnostics.layers.${id}`, desc: 'playground:epsPreview.diagnostics.help',
    detail: 'playground:epsPreview.diagnostics.help', defaultOpacity: 1, kind: 'thematic', group: 'climate', epsOnly: true }
}

export const LAYER_HELP: LayerHelpEntry[] = [
  {
    id: 'satellite',
    label: 'help:layer.satellite.label',
    desc: 'help:layer.satellite.desc',
    detail: 'help:layer.satellite.detail',
    defaultOpacity: 1,
    kind: 'thematic',
    group: 'imagery',
  },
  {
    id: 'terrain',
    label: 'help:layer.terrain.label',
    desc: 'help:layer.terrain.desc',
    detail: 'help:layer.terrain.detail',
    defaultOpacity: 1,
    kind: 'thematic',
    group: 'terrain',
  },
  {
    id: 'landsea',
    label: 'help:layer.landsea.label',
    desc: 'help:layer.landsea.desc',
    detail: 'help:layer.landsea.detail',
    defaultOpacity: 1,
    kind: 'thematic',
    group: 'terrain',
  },
  {
    id: 'plates',
    label: 'help:layer.plates.label',
    desc: 'help:layer.plates.desc',
    detail: 'help:layer.plates.detail',
    defaultOpacity: 0.8,
    kind: 'fill',
    group: 'terrain',
  },
  {
    id: 'boundaries',
    label: 'help:layer.boundaries.label',
    desc: 'help:layer.boundaries.desc',
    detail: 'help:layer.boundaries.detail',
    defaultOpacity: 0.8,
    kind: 'feature',
    group: 'terrain',
  },
  {
    id: 'koppen',
    label: 'help:layer.koppen.label',
    desc: 'help:layer.koppen.desc',
    detail: 'help:layer.koppen.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'climate',
  },
  {
    id: 'ucc',
    label: 'help:layer.ucc.label',
    desc: 'help:layer.ucc.desc',
    detail: 'help:layer.ucc.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'climate',
    experimentalOnly: true,
  },
  {
    id: 'temperature',
    label: 'help:layer.temperature.label',
    desc: 'help:layer.temperature.desc',
    detail: 'help:layer.temperature.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'climate',
    monthlyCapable: true,
  },
  {
    id: 'temperatureRange',
    label: 'help:layer.temperatureRange.label',
    desc: 'help:layer.temperatureRange.desc',
    detail: 'help:layer.temperatureRange.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'climate',
  },
  {
    id: 'precipitation',
    label: 'help:layer.precipitation.label',
    desc: 'help:layer.precipitation.desc',
    detail: 'help:layer.precipitation.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'climate',
    monthlyCapable: true,
  },
  {
    id: 'driestMonthPrecipitation',
    label: 'help:layer.driestMonthPrecipitation.label',
    desc: 'help:layer.driestMonthPrecipitation.desc',
    detail: 'help:layer.driestMonthPrecipitation.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'climate',
  },
  {
    id: 'windSpeed',
    label: 'help:layer.windSpeed.label',
    desc: 'help:layer.windSpeed.desc',
    detail: 'help:layer.windSpeed.detail',
    defaultOpacity: 1,
    kind: 'thematic',
    group: 'climate',
    monthlyCapable: true,
  },
  epsLayerHelp('epsClouds'),
  {
    id: 'temperatureError',
    label: 'help:layer.temperatureError.label',
    desc: 'help:layer.temperatureError.desc',
    detail: 'help:layer.temperatureError.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'dev',
    devOnly: true,
    earthOnly: true,
  },
  {
    id: 'precipitationError',
    label: 'help:layer.precipitationError.label',
    desc: 'help:layer.precipitationError.desc',
    detail: 'help:layer.precipitationError.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'dev',
    devOnly: true,
    earthOnly: true,
  },
  {
    id: 'pressureError',
    label: 'help:layer.pressureError.label',
    desc: 'help:layer.pressureError.desc',
    detail: 'help:layer.pressureError.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'dev',
    devOnly: true,
    earthOnly: true,
    monthlyOnly: true,
  },
  {
    id: 'windError',
    label: 'help:layer.windError.label',
    desc: 'help:layer.windError.desc',
    detail: 'help:layer.windError.detail',
    defaultOpacity: 0.85,
    kind: 'feature',
    group: 'dev',
    devOnly: true,
    earthOnly: true,
  },
  {
    id: 'currentError',
    label: 'help:layer.currentError.label',
    desc: 'help:layer.currentError.desc',
    detail: 'help:layer.currentError.detail',
    defaultOpacity: 0.85,
    kind: 'feature',
    group: 'dev',
    devOnly: true,
    earthOnly: true,
  },
  {
    id: 'pressure',
    label: 'help:layer.pressure.label',
    desc: 'help:layer.pressure.desc',
    detail: 'help:layer.pressure.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'climate',
    monthlyCapable: true,
  },
  {
    id: 'slp',
    label: 'help:layer.slp.label',
    desc: 'help:layer.slp.desc',
    detail: 'help:layer.slp.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'climate',
    monthlyCapable: true,
    earthOnly: true,
  },
  epsLayerHelp('epsMoisture'),
  epsLayerHelp('epsIce'),
  epsLayerHelp('epsRadiation'),
  epsLayerHelp('epsSurfaceEnergy'),
  {
    id: 'biomes',
    label: 'help:layer.biomes.label',
    desc: 'help:layer.biomes.desc',
    detail: 'help:layer.biomes.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'ecology',
  },
  {
    id: 'npp',
    label: 'help:layer.npp.label',
    desc: 'help:layer.npp.desc',
    detail: 'help:layer.npp.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'ecology',
  },
  {
    id: 'domesticable',
    label: 'help:layer.domesticable.label',
    desc: 'help:layer.domesticable.desc',
    detail: 'help:layer.domesticable.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    // Domestication potential is a civilization-layer concern (where
    // societies can arise); it reads ecology inputs but the panel group is
    // information architecture only — the thematic compositing slot is
    // unchanged (decoupled by design, see MapLayerPanel header comment).
    group: 'civilization',
  },
  {
    id: 'soil',
    label: 'help:layer.soil.label',
    desc: 'help:layer.soil.desc',
    detail: 'help:layer.soil.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'ecology',
  },
  {
    id: 'provinces',
    label: 'help:layer.provinces.label',
    desc: 'help:layer.provinces.desc',
    detail: 'help:layer.provinces.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'ecology',
  },
  {
    id: 'habitable',
    label: 'help:layer.habitable.label',
    desc: 'help:layer.habitable.desc',
    detail: 'help:layer.habitable.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'civilization',
  },
  {
    id: 'agriculture',
    label: 'help:layer.agriculture.label',
    desc: 'help:layer.agriculture.desc',
    detail: 'help:layer.agriculture.detail',
    defaultOpacity: 0.85,
    kind: 'thematic',
    group: 'civilization',
  },
  {
    id: 'namingRegions',
    label: 'help:layer.namingRegions.label',
    desc: 'help:layer.namingRegions.desc',
    detail: 'help:layer.namingRegions.detail',
    defaultOpacity: 0.84,
    kind: 'thematic',
    group: 'civilization',
  },
  {
    id: 'settlements',
    label: 'help:layer.settlements.label',
    desc: 'help:layer.settlements.desc',
    detail: 'help:layer.settlements.detail',
    defaultOpacity: 1,
    kind: 'feature',
    group: 'civilization',
  },
  {
    id: 'rivers', label: 'help:layer.rivers.label', desc: 'help:layer.rivers.desc',
    detail: 'help:layer.rivers.detail', group: 'water', kind: 'feature', defaultOpacity: 1,
  },
  {
    id: 'roads',
    label: 'help:layer.roads.label',
    desc: 'help:layer.roads.desc',
    detail: 'help:layer.roads.detail',
    defaultOpacity: 1,
    kind: 'feature',
    group: 'civilization',
  },
  {
    id: 'shipping',
    label: 'help:layer.shipping.label',
    desc: 'help:layer.shipping.desc',
    detail: 'help:layer.shipping.detail',
    defaultOpacity: 1,
    kind: 'feature',
    group: 'civilization',
  },
  {
    id: 'districts',
    label: 'help:layer.districts.label',
    desc: 'help:layer.districts.desc',
    detail: 'help:layer.districts.detail',
    defaultOpacity: 1,
    kind: 'feature',
    group: 'civilization',
  },
  {
    id: 'currents',
    label: 'help:layer.currents.label',
    desc: 'help:layer.currents.desc',
    detail: 'help:layer.currents.detail',
    defaultOpacity: 0.75,
    kind: 'feature',
    group: 'climate',
  },
  {
    id: 'winds',
    label: 'help:layer.winds.label',
    desc: 'help:layer.winds.desc',
    detail: 'help:layer.winds.detail',
    defaultOpacity: 0.6,
    kind: 'feature',
    group: 'climate',
    monthlyCapable: true,
  },
]

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

export interface ControlHelpEntry {
  action: string
  description: string
}

export const CONTROL_HELP: ControlHelpEntry[] = [
  { action: 'help:control.mapExport.action', description: 'help:control.mapExport.description' },
  { action: 'help:control.layerSearch.action', description: 'help:control.layerSearch.description' },
  { action: 'help:control.drag.action', description: 'help:control.drag.description' },
  { action: 'help:control.rightDrag.action', description: 'help:control.rightDrag.description' },
  { action: 'help:control.scroll.action', description: 'help:control.scroll.description' },
  { action: 'help:control.nKey.action', description: 'help:control.nKey.description' },
  { action: 'help:control.timeMode.action', description: 'help:control.timeMode.description' },
  { action: 'help:control.timeSeason.action', description: 'help:control.timeSeason.description' },
  { action: 'help:control.sunTime.action', description: 'help:control.sunTime.description' },
  { action: 'help:control.sunToggle.action', description: 'help:control.sunToggle.description' },
  { action: 'help:control.hoverCell.action', description: 'help:control.hoverCell.description' },
  { action: 'help:control.hoverLeave.action', description: 'help:control.hoverLeave.description' },
  { action: 'help:control.ctrlClick.action', description: 'help:control.ctrlClick.description' },
  { action: 'help:control.dblClick.action', description: 'help:control.dblClick.description' },
  { action: 'help:control.esc.action', description: 'help:control.esc.description' },
  { action: 'help:control.clickPlanet.action', description: 'help:control.clickPlanet.description' },
  { action: 'help:control.dblClickPlanet.action', description: 'help:control.dblClickPlanet.description' },
  { action: 'help:control.clean.action', description: 'help:control.clean.description' },
  { action: 'help:control.spin.action', description: 'help:control.spin.description' },
  { action: 'help:control.measure.action', description: 'help:control.measure.description' },
  { action: 'help:control.switchBody.action', description: 'help:control.switchBody.description' },
]

// ---------------------------------------------------------------------------
// Core concepts
// ---------------------------------------------------------------------------

export interface ConceptHelpEntry {
  title: string
  summary: string
}

export const CONCEPT_HELP: ConceptHelpEntry[] = [
  { title: 'help:concept.dag.title', summary: 'help:concept.dag.summary' },
  { title: 'help:concept.branch.title', summary: 'help:concept.branch.summary' },
  { title: 'help:concept.simulationGrid.title', summary: 'help:concept.simulationGrid.summary' },
  { title: 'help:concept.cortial.title', summary: 'help:concept.cortial.summary' },
]

// ---------------------------------------------------------------------------
// A chapter and each of its entries have language-independent link targets.
export interface HelpTopic {
  id: string
  title: string
}

export interface HelpChapter extends HelpTopic {
  entries: (HelpTopic & { content: string })[]
}

function kindKey(kind: LayerKind): string {
  switch (kind) {
    case 'thematic': return 'help:kindThematic'
    case 'fill': return 'help:kindFill'
    case 'feature': return 'help:kindFeature'
    default: return 'help:kindBase'
  }
}

export function helpChapters(t: TFunc): HelpChapter[] {
  // Slugs follow the order of entries in both locales. Moving a topic must
  // move its slug too, so links never depend on translated text or position.
  function chapter(id: string, key: string, slugs: string[]): HelpChapter {
    const prefix = `help:section.${key}`
    return {
      id, title: t(`${prefix}.title`),
      entries: slugs.map((slug, index) => ({
        id: `${id}-${slug}`,
        title: t(`${prefix}.entries.${index}.title`),
        content: t(`${prefix}.entries.${index}.content`),
      })),
    }
  }

  return [
    chapter('worlds', 'worlds', [
      'create', 'open', 'build-options', 'planet-parameters', 'overview', 'navigation', 'structure', 'branches', 'build',
    ]),
    ...LAYER_GROUPS.map(group => ({
      id: `map-${group.id}`,
      title: t(group.label),
      entries: LAYER_HELP.filter(layer => layer.group === group.id && (!layer.experimentalOnly || experimentalFeaturesAvailable))
        .map(layer => ({
          id: `map-${group.id}-${layer.id}`,
          title: t(layer.label),
          content: `${t(layer.detail)}\n\n${t('help:layerEntrySuffix', {
            opacity: Math.round(layer.defaultOpacity * 100), kind: t(kindKey(layer.kind)),
          })}`,
        })),
    })).filter(group => group.entries.length),
    {
      id: 'map-controls', title: t('help:section.mapControls.title'),
      entries: CONTROL_HELP.map(c => ({
        id: `map-controls-${c.action.split('.')[1]}`, title: t(c.action), content: t(c.description),
      })),
    },
    chapter('map-time', 'mapTime', ['months', 'lighting', 'resolution']),
    chapter('region-selection', 'regionSelection', ['extent', 'move', 'inspect']),
    chapter('stellar-viewer', 'stellarViewer', ['parameters', 'structure', 'properties', 'orbits', 'controls', 'textures', 'habitable-zone', 'details']),
    chapter('globe-viewer', 'globeViewer', ['controls', 'layers', 'metrics']),
    chapter('explore-controls', 'exploreControls', ['camera', 'settlements', 'entry', 'shortcuts', 'debug']),
    chapter('sky-viewer', 'skyViewer', ['overview', 'orientation', 'time', 'events', 'culture']),
    chapter('civmap', 'civmap', ['overview', 'controls']),
    chapter('packs', 'packs', ['open', 'refinement', 'export', 'layers', 'inspect', 'download', 'local', 'compute', 'browser']),
    {
      id: 'concepts', title: t('help:section.concepts.title'),
      entries: CONCEPT_HELP.map(c => ({
        id: `concepts-${c.title.split('.')[1]}`, title: t(c.title), content: t(c.summary),
      })),
    },
    chapter('cli', 'cli', ['create', 'build', 'terrain', 'serve', 'branches', 'climate', 'narration']),
    chapter('docs', 'docs', ['design', 'usage', 'knowledge', 'worldbuilding']),
  ]
}
