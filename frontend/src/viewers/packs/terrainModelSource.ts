/**
 * Published web model bundles used by browser terrain refinement. Model URLs
 * and manifest digests are maintained here for development, local and static builds.
 */
import { recipe } from '../../td-core/tdRecipe.ts'

const publishedModel = {
  url: 'https://modelscope.cn/models/fy95102/dreamulator-models/resolve/master/terrain-diffusion/90m-v1/',
  sha256: 'd28321b9f8429bf832edd7319ff36a95334c9a82eede783b4ab35bf779865d14',
}

export const terrainModelUrl = publishedModel.url
export const terrainModelHash = publishedModel.sha256
export const terrainModelConfigured = /^[a-f0-9]{64}$/.test(terrainModelHash)
export const loadTerrainRefinement = () => import('./runTerrainRefinement')

export type TerrainTier = '90m' | '30m'

/**
 * Published 30 m web bundle. An empty or invalid digest disables the 30 m tier
 * in browser and static builds as a withdrawal guard; local API mode is unaffected.
 */
const published30m = {
  url: 'https://modelscope.cn/models/fy95102/dreamulator-models/resolve/master/terrain-diffusion/30m-v1/',
  // Digest of the LF bytes the model host serves; the export writes LF to match.
  sha256: '40e3c3630792e49b06cf5c83b67bdd20855f05e23a410c355aa60fb64cf98e80',
}
export const browser30mPublished = /^[a-f0-9]{64}$/.test(published30m.sha256)
export const terrainModelUrlFor = (tier: TerrainTier) =>
  tier === '30m' && browser30mPublished ? published30m.url : terrainModelUrl
export const terrainModelHashFor = (tier: TerrainTier) =>
  tier === '30m' && browser30mPublished ? published30m.sha256 : terrainModelHash
export const coarseKmForTier = (tier: TerrainTier) => recipe.coarseKm[tier]
