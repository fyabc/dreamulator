import * as THREE from 'three'
import type { CubeTerrain } from './cubeTerrain'
import { cubeGLSL, cubeUniforms } from './cubeShader'

/** Project only on explicit export. Reuse the display shader without map
 * annotations, lighting or relief. WebGL readback is already south-first. */
export function exportCubeSurface(cube: CubeTerrain, width: number) {
  if (!cube.surface) throw new Error('Satellite inputs are unavailable')
  const height = width/2
  const renderer = new THREE.WebGLRenderer({ antialias: false, depth: false })
  const geometry = new THREE.PlaneGeometry(2, 2)
  const material = new THREE.ShaderMaterial({
    uniforms: {
      ...cubeUniforms({ cube, coast: false, relief: false, landsea: false }),
      strip: { value: new THREE.Vector2() },
    },
    vertexShader: `
      varying vec2 vUv;
      uniform vec2 strip;
      void main() {
        vUv = vec2(uv.x,strip.x+uv.y*strip.y);
        gl_Position = vec4(position.xy,0.,1.);
      }`,
    fragmentShader: `
      ${cubeGLSL}
      varying vec2 vUv;
      void main() {
        gl_FragColor = vec4(cubeColor(vUv),1.);
        #include <colorspace_fragment>
      }`,
  })
  try {
    const gl = renderer.getContext()
    const data = new Uint8Array(width*height*4)
    const panel = new THREE.Mesh(geometry,material)
    const camera = new THREE.Camera()
    panel.frustumCulled = false
    const rows = Math.min(height,256)
    renderer.setSize(width,rows,false)
    if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== rows) throw new Error('Export size unavailable')
    for (let y = 0; y < height; y += rows) {
      material.uniforms.strip.value.set(y/height,rows/height)
      renderer.render(panel,camera)
      gl.readPixels(0,0,width,Math.min(rows,height-y),gl.RGBA,gl.UNSIGNED_BYTE,data.subarray(y*width*4))
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('Satellite export failed')
    }
    return { width, height, data }
  } finally {
    geometry.dispose()
    material.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
  }
}
