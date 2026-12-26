/** Offline only. Project the same body-fixed field to SphereGeometry UVs. */
import * as THREE from 'three'
import shader from './surface.glsl?raw'
import { bodyStyleColor, starBodyColor, surfaceKind, Surface, type BodyStyle } from './surface'

export function bake(style: BodyStyle & { temperature?: number }, width: number) {
  const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true })
  const scene = new THREE.Scene()
  const kind = surfaceKind(style)
  const color = kind === Surface.star ? starBodyColor(style.temperature) : bodyStyleColor(style)
  const material = new THREE.ShaderMaterial({
    uniforms: {
      kind: { value: kind },
      tint: { value: new THREE.Color(color).convertLinearToSRGB() },
    },
    vertexShader: `
      varying vec2 coord;
      void main() {
        coord = uv;
        gl_Position = vec4(position.xy, 0., 1.);
      }`,
    fragmentShader: `
      varying vec2 coord;
      uniform float kind;
      uniform vec3 tint;
      ${shader}
      void main() {
        vec2 angle = coord * vec2(6.28318530718, 3.14159265359);
        vec3 p = vec3(-cos(angle.x) * sin(angle.y), -cos(angle.y), sin(angle.x) * sin(angle.y));
        gl_FragColor = vec4(bodyAlbedo(p, kind, tint, bodyFootprint(p), vec3(0.)), 1.);
      }`,
  })
  const quad = new THREE.PlaneGeometry(2, 2)
  try {
    renderer.debug.onShaderError = (gl, program, vert, frag) => {
      throw new Error([gl.getProgramInfoLog(program), gl.getShaderInfoLog(vert), gl.getShaderInfoLog(frag)].join('\n'))
    }
    renderer.setSize(width, width / 2, false)
    const gl = renderer.getContext()
    if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== width / 2) {
      throw new Error('Baking exceeds the available drawing buffer')
    }
    scene.add(new THREE.Mesh(quad, material))
    renderer.render(scene, new THREE.Camera())
    const url = renderer.domElement.toDataURL()
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('WebGL bake failed')
    return url
  } finally {
    quad.dispose()
    material.dispose()
    renderer.dispose()
  }
}
