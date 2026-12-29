import type { HeightmapMapping } from '../projects/heightmapWorld'

// Fixed encoding of the Material seed 42 PNG. The observed extrema are inside this range.
export const sampleFile = 'bay-height.png'
export const sampleScale = { elevMinM: -11000, elevMaxM: 9000, seaLevelM: 0 } as const
export const sampleHash = '1f27156f13da67aed120e2e5764066e8419cc4005a7c4f92de4d7b535aa5d395'

export function hasSampleScale(mapping: HeightmapMapping) {
  return mapping.mode === 'range' && mapping.min_m === sampleScale.elevMinM &&
    mapping.max_m === sampleScale.elevMaxM && mapping.sea_level_m === sampleScale.seaLevelM
}
