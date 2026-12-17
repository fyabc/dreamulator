import { hashDraw } from '../../voxel-core/voxelNoise'
import type { ElevationRaster } from './elevationRaster'

export const terrainDiagnosticSpanKm = 46
export const terrainDiagnosticFixtures = ['hills', 'coast'] as const
export type TerrainDiagnosticFixture = typeof terrainDiagnosticFixtures[number]

const side = 128
const gradients = [[1, 0], [-1, 0], [0, 1], [0, -1],
  [Math.SQRT1_2, Math.SQRT1_2], [-Math.SQRT1_2, Math.SQRT1_2],
  [Math.SQRT1_2, -Math.SQRT1_2], [-Math.SQRT1_2, -Math.SQRT1_2]]
const fade = (t: number) => t * t * t * (t * (6 * t - 15) + 10)
const lerp = (a: number, b: number, t: number) => a + (b - a) * t

function perlin(x: number, y: number, seed: number, octave: number) {
  const col = Math.floor(x)
  const row = Math.floor(y)
  const dx = x - col
  const dy = y - row
  const dot = (i: number, j: number) => {
    const [gx, gy] = gradients[Math.floor(hashDraw(seed, octave, col + i, row + j, 0) * gradients.length)]
    return gx * (dx - i) + gy * (dy - j)
  }
  const fx = fade(dx)
  return lerp(lerp(dot(0, 0), dot(1, 0), fx), lerp(dot(0, 1), dot(1, 1), fx), fade(dy))
}

export function makeTerrainDiagnosticFixture(fixture: TerrainDiagnosticFixture): ElevationRaster {
  const values = new Float32Array(side * side)
  const seed = fixture === 'hills' ? 273 : 418
  for (let row = 0; row < side; row++) {
    for (let col = 0; col < side; col++) {
      const x = (col + 0.5) / side
      const y = (row + 0.5) / side
      let noise = 0
      for (let octave = 0; octave < 4; octave++) {
        const frequency = 2 ** (octave + 1)
        noise += perlin(x * frequency + 0.41, y * frequency + 0.73, seed, octave) / 2 ** octave
      }
      values[row * side + col] = fixture === 'hills' ? 680 + 800 * noise : 850 * (x - 0.46) + 660 * noise
    }
  }
  return { width: side, height: side, values }
}
