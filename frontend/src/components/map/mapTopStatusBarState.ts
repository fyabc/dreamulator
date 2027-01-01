import type { BuildPlan } from '../../api/buildJobs'
import type { MapResultChoice, MapResultView } from '../../viewers/map/useTemperatureTrialPreview'
import { planLayerState } from './layerStripState'

/**
 * Pure decisions behind the map's top status bar, so the rules for what the
 * bar shows live apart from rendering and can be tested directly.
 *
 * The bar answers two questions side by side: which result the map shows
 * (official build or a development result) and whether the official result is
 * up to date with the world's inputs (the build state), plus the next action.
 */

export type BuildSummaryKind = 'building' | 'pending' | 'unbuilt' | 'fresh' | 'unverified'

/** Every engine layer lacks derived data: the world has never been built. */
export function allLayersAbsent(plan: BuildPlan): boolean {
  return plan.layers.length > 0 && plan.layers.every(layer => layer.derived_fresh === 'absent')
}

export function buildSummaryKind(plan: BuildPlan, active: boolean): BuildSummaryKind {
  if (active) return 'building'
  if (!plan.start_layer) return plan.layers.some(layer => layer.derived_fresh === 'unverified') ? 'unverified' : 'fresh'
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
  /** A browser world may contain a source raster, a full build, or both. */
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

type BaseResult = 'officialResult' | 'sourceRaster' | 'referenceResult'
// Browser ownership also applies to full builds. A stale build remains viewable until replaced.
export function baseResultLabel(kind: BuildKind, plan: BuildPlan | null, awaitingBuild: boolean): BaseResult {
  if (awaitingBuild || (kind === 'browser' && (!plan || allLayersAbsent(plan)))) return 'sourceRaster'
  return kind === 'reference' ? 'referenceResult' : 'officialResult'
}

type ResultLabel = BaseResult | 'fastTrial' | 'savedClimate' | 'epsTrial'

/** Choose only among results the map can already display. */
export function resultSegment(base: BaseResult,
  input: Pick<MapResultView, 'current' | 'fastAvailable' | 'epsAvailable' | 'saved'>) {
  const options: { value: MapResultChoice; label: ResultLabel }[] = [{ value: 'base', label: base }]
  if (input.fastAvailable) options.push({ value: 'fast', label: input.saved ? 'savedClimate' : 'fastTrial' })
  if (input.epsAvailable) options.push({ value: 'eps', label: 'epsTrial' })
  return { options, selected: options.find(option => option.value === input.current) ?? options[0] }
}
