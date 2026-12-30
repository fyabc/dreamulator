import type { CubeSimulationGrid } from './cubeProjection'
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

const dot = (a: number[], b: number[]) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2]

// Extend each face by one cell, rotating or reversing the edge as required.
// A corner ghost is the mean of the three incident cells. This gives all
// three faces the same bilinear limit, including when one value is missing.
export function extendFaces(pixels: Float32Array | Uint8Array, { frames, face_size: n }: CubeSimulationGrid,
  packedValidity = false) {
  const side = n + 2
  const offset = (f: number, x: number, y: number) => ((f * side + y) * side + x) * 4
  frames.forEach(([normal, right, down], f) => {
    for (const horizontal of [true, false]) {
      const axis = horizontal ? down : right
      const along = horizontal ? right : down
      for (const sign of [-1, 1]) {
        const neighbour = frames.findIndex(([other]) => dot(other, axis) === sign)
        const [, u, v] = frames[neighbour]
        const edge = sign < 0 ? 0 : n + 1
        const index = (a: number[], i: number) =>
          (n + 1 + (n - 1) * dot(normal, a) + (2*i - n - 1) * dot(along, a)) / 2
        for (let i = 1; i <= n; i++) {
          const src = offset(neighbour, index(u, i), index(v, i))
          const dst = horizontal ? offset(f, i, edge) : offset(f, edge, i)
          pixels.copyWithin(dst, src, src + 4)
        }
      }
    }
    for (const x of [0, n + 1]) for (const y of [0, n + 1]) {
      const a = x === 0 ? 1 : n, b = y === 0 ? 1 : n
      const dst = offset(f, x, y)
      const center = offset(f,a,b), edgeX = offset(f,x,b), edgeY = offset(f,a,y)
      for (let c = 0; c < 4; c++) {
        const read = (i: number) => c === 3 && packedValidity ? pixels[i+c] % 2 : pixels[i+c]
        const mean = (read(center) + read(edgeX) + read(edgeY)) / 3
        pixels[dst+c] = pixels instanceof Uint8Array ? Math.round(mean) : mean
      }
    }
  })
}
