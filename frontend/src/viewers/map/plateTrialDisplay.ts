import * as THREE from 'three'
import type { PlateSummary } from '../../playground/plateTrial.worker'

export interface PlateResult {
  summary: PlateSummary
  grid: Uint32Array
  labels: Uint16Array
  boundary: Uint8Array
  field: Float32Array
}
export type PlateLayer = 'plates' | 'boundary' | 'strength' | 'original'
export interface PlateOverlay { texture: THREE.DataTexture; opacity: number }

export function plateTexture(data: PlateResult, layer: PlateLayer, preview?: Uint16Array) {
  const { grid, field, labels, boundary, summary } = data
  const colors = new Uint32Array(labels.length)
  const palette = summary.plates.map(p => Number.parseInt(p.color.slice(1), 16))
  for (let i = 0; i < labels.length; i++) {
    if (layer === 'strength') {
      const s = Math.round(255 * field[i])
      colors[i] = (255 << 24) | (s << 16) | (Math.round(s * 0.55) << 8) | 12
    } else if (preview) {
      colors[i] = (255 << 24) | ((Math.imul(preview[i] + 1, 0x9e3779b1) & 0xbfbfbf) | 0x404040)
    } else if (boundary[i]) colors[i] = layer === 'boundary' ? 0xffffdd61 : 0xff10151e
    else if (layer === 'plates') colors[i] = (255 << 24) | palette[labels[i]]
  }
  const pixels = new Uint8Array(grid.length * 4)
  for (let i = 0; i < grid.length; i++) {
    const c = colors[grid[i]]
    pixels[i * 4] = c >>> 16
    pixels[i * 4 + 1] = c >>> 8
    pixels[i * 4 + 2] = c
    pixels[i * 4 + 3] = c >>> 24
  }
  const width = Math.sqrt(2 * grid.length)
  const texture = new THREE.DataTexture(pixels, width, grid.length / width)
  texture.flipY = true
  texture.colorSpace = THREE.SRGBColorSpace
  texture.needsUpdate = true
  return texture
}

export const plateGLSL = `
uniform sampler2D uCandidatePlates;
uniform float uCandidateOpacity;
vec3 candidateTint(vec2 uv, vec3 base) {
  vec4 overlay = texture2D(uCandidatePlates, uv);
  return mix(base, overlay.rgb, overlay.a * uCandidateOpacity);
}
`
export function plateUniforms(overlay?: PlateOverlay) {
  return { uCandidatePlates: { value: overlay?.texture ?? null }, uCandidateOpacity: { value: overlay?.opacity ?? 0 } }
}
export function tintPlateGlobe(shader: THREE.WebGLProgramParametersWithUniforms, overlay: PlateOverlay) {
  Object.assign(shader.uniforms, plateUniforms(overlay))
  shader.fragmentShader = plateGLSL + shader.fragmentShader.replace('#include <map_fragment>',
    '#include <map_fragment>\n diffuseColor.rgb = candidateTint(vMapUv, diffuseColor.rgb);')
}
