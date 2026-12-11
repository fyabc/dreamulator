/**
 * The shared vocabulary of the refinement form. Both backends run the same
 * model, but each supports only some of the methods and parameters; an option
 * the active backend cannot run stays listed and is marked as such.
 */

import type { TerrainMethod } from './terrainRecommendation'
import type { RegionRefinementMode, RegionRefinementSource } from './types'

export type RefinementBackend = 'local' | 'webgpu'
export type RefinementMethod = TerrainMethod | 'hydrology'

/** Display order of the methods in the form. */
export const refinementMethods: readonly RefinementMethod[] = ['redraw', 'enhanced', 'blend', 'hydrology']

const supported = {
  // The local pipeline has no decoder gain; the browser pipeline computes no rivers.
  local: ['redraw', 'blend', 'hydrology'] as const,
  webgpu: ['redraw', 'enhanced', 'blend'] as const,
}

export function methodSupported(backend: 'webgpu', method: RefinementMethod | null | undefined): method is TerrainMethod
export function methodSupported(backend: 'local', method: RefinementMethod | null | undefined): method is RegionRefinementMode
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
  const follow = recommended && methodSupported(backend, recommended) ? recommended
    : backend === 'local' ? 'redraw' : null
  return { method: choice && methodSupported(backend, choice) ? choice : follow, follow }
}

export interface LocalRefinementForm {
  method: RefinementMethod
  inputPx: number | null
  nativeKm: number | null
  wavelengthKm: number | null
  riverThreshold: number | null
}

/** The request for the local backend. A blank setting is omitted, so the server applies its own default. */
export function localRequest(source: RegionRefinementSource, form: LocalRefinementForm): RegionRefinementSource {
  const blend = form.method === 'blend'
  return {
    ...(source.kind === 'world' ? { ...source, input_px: form.inputPx ?? source.input_px ?? 512 } : source),
    mode: form.method === 'blend' || form.method === 'hydrology' ? form.method : 'redraw',
    native_resolution_km: blend ? form.nativeKm ?? undefined : undefined,
    preserve_wavelength_km: blend ? form.wavelengthKm ?? undefined : undefined,
    river_threshold: form.riverThreshold ?? undefined,
  }
}
