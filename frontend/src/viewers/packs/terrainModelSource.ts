/**
 * The published web model bundle this inference code is written for. The build
 * variables override it to try a new bundle before it becomes the default.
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

/** The 30 m web bundle lands here once exported and published; until its digest
 *  is recorded the static site keeps the 30 m tier disabled. */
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
