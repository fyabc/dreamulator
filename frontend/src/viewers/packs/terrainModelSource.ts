/**
 * The published web model bundle this inference code is written for. The build
 * variables override it to try a new bundle before it becomes the default.
 */

const publishedModel = {
  url: 'https://modelscope.cn/models/fy95102/dreamulator-models/resolve/master/terrain-diffusion/v1/',
  sha256: '8f939e490b9568dd322302cabd2e4e01e23ee5d3e32b047b2a1b6eae1d7f83f9',
}

export const terrainModelUrl = import.meta.env.VITE_TD_MODEL_URL?.trim() || publishedModel.url
export const terrainModelHash = import.meta.env.VITE_TD_MODEL_SHA256?.trim().toLowerCase() || publishedModel.sha256
export const terrainModelConfigured = /^[a-f0-9]{64}$/.test(terrainModelHash)
export const loadTerrainRefinement = () => import('./runTerrainRefinement')
