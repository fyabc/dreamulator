/**
 * The published web model bundle this inference code is written for. The build
 * variables override it to try a new bundle before it becomes the default.
 */

const publishedModel = {
  url: 'https://modelscope.cn/models/fy95102/dreamulator-models/resolve/master/terrain-diffusion/90m-v1/',
  sha256: '8f939e490b9568dd322302cabd2e4e01e23ee5d3e32b047b2a1b6eae1d7f83f9',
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
  sha256: 'bf06502f97836c85d8285f8ff548a207314e579fe7444cdf9f13e6fc13e98965',
}
export const browser30mPublished = /^[a-f0-9]{64}$/.test(published30m.sha256)
export const terrainModelUrlFor = (tier: TerrainTier) =>
  tier === '30m' && browser30mPublished ? published30m.url : terrainModelUrl
export const terrainModelHashFor = (tier: TerrainTier) =>
  tier === '30m' && browser30mPublished ? published30m.sha256 : terrainModelHash
export const coarseKmForTier = (tier: TerrainTier) => (tier === '30m' ? 7.86 : 23)
