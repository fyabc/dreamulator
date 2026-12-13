export type TerrainRecipe = { seed: number; residualGain: number } &
  ({ method: 'redraw' | 'enhanced' } | { method: 'blend'; preserveKm: number })
export type TerrainMethod = TerrainRecipe['method']
/** `generated` marks terrain the engine made itself, such as a truth raster or the model mesh. */
export type TerrainSource = { generated?: boolean }

export type TerrainRecommendation = { method: 'redraw'; reason: 'coarse' | 'generated' } |
  { method: null; reason: 'detail' | 'dense' }

export const defaultTerrainSeed = 42
export const maxTerrainSeed = 2 ** 31 - 1
export const defaultEnhancedGain = 2
export const minEnhancedGain = 1
export const maxEnhancedGain = 3

export function terrainSeed(value: string) {
  if (!value.trim()) return defaultTerrainSeed
  const seed = Number(value)
  return Number.isInteger(seed) && seed >= 0 && seed <= maxTerrainSeed ? seed : null
}

export function enhancedTerrainGain(value: string) {
  if (!value.trim()) return defaultEnhancedGain
  const gain = Number(value)
  return gain >= minEnhancedGain && gain <= maxEnhancedGain ? gain : null
}

export function terrainRecipe(method: TerrainMethod | null | undefined, nativeKm: number | null, outputKm: number, {
  seed = '', gain = '', wavelength = '',
}: { seed?: string; gain?: string; wavelength?: string } = {}): TerrainRecipe | null {
  const parsedSeed = terrainSeed(seed)
  if (parsedSeed === null) return null
  const residualGain = method === 'enhanced' ? enhancedTerrainGain(gain) : 1
  if (residualGain === null) return null
  if (method === 'redraw' || method === 'enhanced') return { method, seed: parsedSeed, residualGain }
  if (method !== 'blend' || nativeKm === null || nativeKm <= outputKm) return null
  const preserveKm = wavelength.trim() ? Number(wavelength) : nativeKm * 4
  if (Number.isFinite(preserveKm) && preserveKm >= 4 * outputKm) return { method, preserveKm, seed: parsedSeed, residualGain }
  return null
}

export function nativeTerrainSpacing(value: string) {
  const spacing = Number(value)
  return Number.isFinite(spacing) && spacing > 0 ? spacing : null
}

/**
 * A source finer than the model's input grid is left unselected only when it
 * carries surveyed detail worth keeping. Engine-generated terrain has none,
 * so redrawing is suggested there; repository-backed runs still default to
 * blending so the existing landforms survive unless redraw is chosen.
 */
export function recommendTerrain(
  nativeKm: number | null, modelKm: number, outputKm: number, source: TerrainSource = {},
): TerrainRecommendation | null {
  if (nativeKm === null) return null
  if (nativeKm <= outputKm) return { method: null, reason: 'dense' }
  if (nativeKm < modelKm && !source.generated) return { method: null, reason: 'detail' }
  return { method: 'redraw', reason: source.generated ? 'generated' : 'coarse' }
}

/**
 * Adaptive output tier: the tier whose conditioning coarse grid sits closest
 * to the source's native spacing carries the most real detail into the model.
 * With a ~5 km truth the 7.86 km grid of the 30 m tier wins over 23 km.
 */
export function recommendedOutputTier(nativeKm: number | null): '90m' | '30m' {
  if (nativeKm === null || !Number.isFinite(nativeKm) || nativeKm <= 0) return '90m'
  return Math.abs(7.86 - nativeKm) <= Math.abs(23 - nativeKm) ? '30m' : '90m'
}
