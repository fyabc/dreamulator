import { sequentialColor } from './utils/colorScales'
import type { ScalarScale } from './scalarLayers'
import { makeTexture } from './layerBakes'

const paletteSize = 512

/** The shader looks up colours after interpolating the scalar field. */
export function makeScalarPalette(scale: ScalarScale) {
  const colors = new Uint8Array(paletteSize * 4)
  for (let i = 0; i < paletteSize; i++) {
    colors.set(sequentialColor(i / (paletteSize - 1), scale.stops), i * 4)
    colors[i * 4 + 3] = 255
  }
  return makeTexture(colors, paletteSize, 1, { nearestMin: false })
}
