import * as THREE from 'three'

/** Faces are stored in the grid's declared face, row, column order.
 * Terrain adds a neighbour halo. Discrete fields have no halo or mipmaps. */
export function cubeBytes(data: Uint8Array<ArrayBuffer>, side: number, format: typeof THREE.RGFormat | typeof THREE.RGBAFormat, fields = 1) {
  const channels = format === THREE.RGFormat ? 2 : 4
  if (data.length !== 6 * fields * side * side * channels) throw new Error('Invalid cube texture size')
  const tex = new THREE.DataArrayTexture(data, side, side, 6 * fields)
  tex.format = format
  tex.minFilter = tex.magFilter = THREE.NearestFilter
  tex.generateMipmaps = false
  tex.needsUpdate = true
  return tex
}
