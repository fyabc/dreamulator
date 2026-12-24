/**
 * The shared vocabulary of the refinement form. Both backends run the same
 * model with the same settings and take the same parameters: the seed, the
 * detail gain of "enhanced" and the blend scale. Only hydrology is
 * implemented by the local pipeline, so the browser lists it as unavailable.
 */

import { defaultEnhancedGain } from './terrainRecommendation'
import type { TerrainMethod } from './terrainRecommendation'
import type { RegionRefinementMode, RegionRefinementSource } from './types'

export type RefinementBackend = 'local' | 'webgpu'
export type RefinementMethod = TerrainMethod | 'hydrology'

/** Display order of the methods in the form. */
export const refinementMethods: readonly RefinementMethod[] = ['redraw', 'enhanced', 'blend', 'hydrology']

const supported = {
  local: refinementMethods,
  // The browser pipeline computes no rivers.
  webgpu: ['redraw', 'enhanced', 'blend'] as const,
}

export function methodSupported(backend: 'webgpu', method: RefinementMethod | null | undefined): method is TerrainMethod
export function methodSupported(backend: 'local', method: RefinementMethod | null | undefined): method is RefinementMethod
export function methodSupported(backend: RefinementBackend, method: RefinementMethod | null | undefined): boolean
export function methodSupported(backend: RefinementBackend, method: RefinementMethod | null | undefined): boolean {
  return (supported[backend] as readonly RefinementMethod[]).includes(method as RefinementMethod)
}

/**
 * The method that runs and the one offered as the default. A choice is kept
 * across backends: when the active backend cannot run it, the default takes
 * over until the user returns to a backend that can.
 */
export function resolveMethod(
  backend: RefinementBackend,
  choice: RefinementMethod | null,
  recommended: RefinementMethod | null,
): { method: RefinementMethod | null; follow: RefinementMethod | null } {
  const follow = recommended && recommended !== 'hydrology' && methodSupported(backend, recommended) ? recommended
    : backend === 'local' ? 'redraw' : null
  return { method: choice && methodSupported(backend, choice) ? choice : follow, follow }
}

export interface LocalRefinementForm {
  method: RefinementMethod
  inputPx: number | null
  /** Repository tier of a world selection; null leaves the server default. */
  tier?: '90m' | '30m' | null
  nativeKm: number | null
  wavelengthKm: number | null
  riverThreshold: number | null
  /** Detail gain of "enhanced"; null leaves it to its default. */
  gain: number | null
  /** Seed of the methods that load the model; null leaves it to the server's default. */
  seed: number | null
}

/**
 * The request for the local backend. A blank setting is omitted, so the server
 * applies its own default. "Enhanced" is a redraw with a larger residual.
 */
export function localRequest(source: RegionRefinementSource, form: LocalRefinementForm): RegionRefinementSource {
  const blend = form.method === 'blend'
  const enhanced = form.method === 'enhanced'
  const inference = blend || enhanced || form.method === 'redraw'
  const mode: RegionRefinementMode = form.method === 'blend' || form.method === 'hydrology' ? form.method : 'redraw'
  return {
    ...(source.kind === 'world'
      ? { ...source, input_px: form.inputPx ?? source.input_px ?? 512, tier: form.tier ?? '90m' }
      : source),
    mode,
    native_resolution_km: blend ? form.nativeKm ?? undefined : undefined,
    preserve_wavelength_km: blend ? form.wavelengthKm ?? undefined : undefined,
    river_threshold: mode === 'hydrology' ? form.riverThreshold ?? undefined : undefined,
    residual_gain: enhanced ? form.gain ?? defaultEnhancedGain : undefined,
    seed: inference ? form.seed ?? undefined : undefined,
  }
}
