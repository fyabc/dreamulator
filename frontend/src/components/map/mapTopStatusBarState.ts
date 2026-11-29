import type { BuildPlan } from '../../api/buildJobs'
import type { MapMode } from '../../viewers/map/useTemperatureTrialPreview'
import { planLayerState } from './layerStripState'

/**
 * Pure decisions behind the map's top status bar, so the rules for what the
 * bar shows live apart from rendering and can be tested directly.
 *
 * The bar answers two questions side by side: which result the map shows
 * (official build or a development result) and whether the official result is
 * up to date with the world's inputs (the build state), plus the next action.
 */

export type BuildSummaryKind = 'building' | 'pending' | 'unbuilt' | 'fresh'

/** Every engine layer lacks derived data: the world has never been built. */
export function allLayersAbsent(plan: BuildPlan): boolean {
  return plan.layers.length > 0 && plan.layers.every(layer => layer.derived_fresh === 'absent')
}

export function buildSummaryKind(plan: BuildPlan, active: boolean): BuildSummaryKind {
  if (active) return 'building'
  if (!plan.start_layer) return 'fresh'
  if (allLayersAbsent(plan)) return 'unbuilt'
  return 'pending'
}

/**
 * Some stale layer is stale only by file modification time (no build record
 * exists for it); the popover then names the basis so a timestamp artefact is
 * not mistaken for a pending rebuild.
 */
export function staleOnMtimeBasis(plan: BuildPlan): boolean {
  const recompute = new Set(plan.recompute)
  return plan.layers.some(
    layer => layer.freshness_basis === 'mtime' && planLayerState(layer, recompute) === 'stale',
  )
}

export type BuildKind =
  /** API mode, a buildable world: the plan drives a build button. */
  | 'server'
  /** Static site, a published world: the exported plan, read-only. */
  | 'static-published'
  /** A reference root: read-only everywhere; explain instead of hiding. */
  | 'reference'
  /** A browser heightmap world on the static site: no engine plan; the climate is built in the browser. */
  | 'browser'
  /** No plan data (older export, or none could be computed): nothing to show. */
  | 'unavailable'

export function buildKind(input: {
  staticMode: boolean
  browserWorld: boolean
  plan: BuildPlan | null | undefined
}): BuildKind {
  if (input.browserWorld) return 'browser'
  if (!input.plan) return 'unavailable'
  if (input.plan.read_only) return 'reference'
  return input.staticMode ? 'static-published' : 'server'
}

export type ResultCaption =
  | 'sourceBuild'
  | 'sourceTrial'
  | 'sourceRaster'
  | 'developmentMissing'

export interface ResultSegmentState {
  /** A 正式/开发 switch; otherwise a static label. */
  control: boolean
  /** The static label shown when `control` is false. */
  label: 'officialResult' | 'browserBuild' | 'sourceRaster'
  /** Text beside the switch naming the source of the current view. */
  caption: ResultCaption | null
}

/**
 * The result segment is a switch only where a development result exists or
 * can be produced (static site: a browser world or a published map with a
 * browser trial manifest). Browser worlds have a single built result, the
 * climate computed in the browser, so they get a plain label instead of a
 * formal/development distinction.
 */
export function resultSegment(input: {
  staticMode: boolean
  browserWorld: boolean
  trialManifest: boolean
  hasResult: boolean
  mode: MapMode
  awaitingBuild: boolean
}): ResultSegmentState {
  if (input.browserWorld) {
    return {
      control: false,
      label: input.mode === 'trial' && input.hasResult ? 'browserBuild' : 'sourceRaster',
      caption: null,
    }
  }
  const control = input.hasResult || (input.staticMode && input.trialManifest)
  const caption: ResultCaption =
    input.mode === 'trial'
      ? input.hasResult ? 'sourceTrial' : 'developmentMissing'
      : input.awaitingBuild ? 'sourceRaster' : 'sourceBuild'
  return { control, label: 'officialResult', caption }
}
