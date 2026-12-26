import * as THREE from 'three'
import type { VoronoiCell } from './types'
import type { MigrationResult, Scenario } from './migration'

export const palette = ['#f6b751', '#32d5c7', '#e884ac', '#9aabff', '#b1db62']
export const letters = 'ABCDE'
export interface MigrationScene {
  cells: VoronoiCell[]
  scenario: Scenario
  result: MigrationResult
  field: THREE.DataTexture
  time: { value: number }
  end: number
  target: number | null
  picking: 'origin' | 'target' | 'replace' | null
  notice: boolean
  cancel: () => void
  clean: boolean
}

// North-first cell index raster shared by both views. Keep actual arrival
// years in float, so the slider and single-cell readout agree at a threshold.
export function migrationField(ids: Uint32Array, width: number, height: number,
  area: Float64Array, result: MigrationResult) {
  const w = Math.min(width, 2048), h = Math.round(height * w / width)
  const data = new Float32Array(w * h * 2)
  for (let y = 0; y < h; y++) {
    const row = Math.floor((y + 0.5) * height / h) * width
    for (let x = 0; x < w; x++) {
      const id = ids[row + Math.floor((x + 0.5) * width / w)]
      if (!area[id]) continue
      const k = (y * w + x) * 2
      data[k] = result.owner[id] < 0 ? 0 : result.year[id]
      data[k+1] = result.owner[id] < 0 ? -1 : result.owner[id] + 1
    }
  }
  const texture = new THREE.DataTexture(data, w, h, THREE.RGFormat, THREE.FloatType)
  texture.flipY = true
  texture.needsUpdate = true
  return texture
}

const colors = palette.map(hex => new THREE.Color(hex))
export const migrationGLSL = /* glsl */ `
uniform sampler2D uMigration;
uniform float uYear;
uniform vec3 uOrigins[5];
vec3 migrationTint(vec2 uv, vec3 base) {
  vec2 cell = texture2D(uMigration, uv).rg;
  float shade = dot(base, vec3(.2126, .7152, .0722));
  if (cell.g == 0.) return mix(base, vec3(.004, .028, .06), .62);
  vec3 emptyLand = mix(base, vec3(.055, .085, .108) + shade * .27, .78);
  if (cell.g < 0. || cell.r > uYear) return emptyLand;
  vec3 tint = uOrigins[int(cell.g)-1];
  float age = uYear - cell.r;
  float rim = 1. - smoothstep(0., 180., age);
  return mix(base, tint * (.63 + .55 * shade), .85) + .24 * rim;
}
`

export function migrationUniforms(scene?: MigrationScene) {
  return { uMigration: { value: scene?.field ?? null }, uYear: scene?.time ?? { value: -1 },
    uOrigins: { value: colors } }
}

export function tintGlobe(shader: THREE.WebGLProgramParametersWithUniforms, scene: MigrationScene) {
  Object.assign(shader.uniforms, migrationUniforms(scene))
  shader.fragmentShader = migrationGLSL + shader.fragmentShader.replace('#include <map_fragment>',
    '#include <map_fragment>\n diffuseColor.rgb = migrationTint(vMapUv, diffuseColor.rgb);')
}
