import * as THREE from 'three'
import shader from './posterTerrain.glsl?raw'
import { posterCamera, radians, type PosterView } from './posterView'
import { regionSurface, type RegionInput } from './regionSurface'
import type { RiverData } from './types'

export async function posterData(job: RegionInput, rivers?: RiverData | null) {
  const { width, height, raster, land, lake, low, high, ctx } = await regionSurface(job)
  const frame = job.frame
  const sea = job.palette.sea
  const bytes = new Uint8Array(width * height * 4)
  let min = Infinity, max = -Infinity, peak = -1, valid = 0, ocean = 0
  ctx.clearRect(0, 0, width, height)
  if (rivers) {
    ctx.lineCap = 'round'
    for (const [i, [[y0, x0], [y1, x1]]] of rivers.segs.entries()) {
      ctx.lineWidth = 1 + Math.sqrt((rivers.flows[i] ?? 0) / Math.max(1, rivers.flowMax)) * 3
      ctx.beginPath()
      ctx.moveTo(width * (.5 + x0 / frame.extentKmX), height * (.5 - y0 / frame.extentKmY))
      ctx.lineTo(width * (.5 + x1 / frame.extentKmX), height * (.5 - y1 / frame.extentKmY))
      ctx.stroke()
    }
  }
  const channels = ctx.getImageData(0, 0, width, height).data
  for (let i = 0; i < land.length; i++) {
    const z = raster.values[i] - sea
    const a = 4 * i
    if (land[i] === 2) {
      bytes[a+2] = 255
      continue
    }
    valid++
    if (!land[i]) ocean++
    if (land[i] && z > max) { max = z; peak = i }
    if (land[i] && z < min) min = z
    const encoded = Math.round(65535 * (raster.values[i] - low) / (high - low || 1))
    bytes[a] = encoded >> 8
    bytes[a+1] = encoded & 255
    bytes[a+2] = !land[i] ? 0 : lake?.[i] ? 127 : channels[a+3] >> 1
    bytes[a+3] = land[i] ? 0 : 255
  }
  const values = Float32Array.from(raster.values, (v, i) => land[i] === 1 ? v - sea : 0)
  return { width, height, frame, bytes, values, raster, land, lake, low: low - sea, range: high - low,
    min: peak < 0 ? 0 : min, max: peak < 0 ? 0 : max, peak, ocean: ocean / valid }
}

export type PosterData = Awaited<ReturnType<typeof posterData>>

// One persistent mesh and one drawing buffer. The PNG and preview read the same frame.
export function terrainRenderer(data: PosterData) {
  const { width, height, frame, bytes } = data
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true })
  renderer.setSize(1920, 1080, false)
  const gl = renderer.getContext()
  renderer.debug.onShaderError = (gl, program, v, f) => {
    throw new Error([gl.getProgramInfoLog(program), gl.getShaderInfoLog(v), gl.getShaderInfoLog(f)].join('\n'))
  }
  const field = new THREE.DataTexture(bytes, width, height)
  field.minFilter = field.magFilter = THREE.LinearFilter
  field.needsUpdate = true
  const gx = Math.max(2, Math.ceil(width / 2)), gy = Math.max(2, Math.ceil(height / 2))
  const geometry = new THREE.PlaneGeometry(1, 1, gx + 2, gy + 2)
  const survey = new THREE.Texture()
  survey.flipY = false
  const uniforms = {
    survey: { value: survey }, printMode: { value: false },
    field: { value: field }, extent: { value: [frame.extentKmX, frame.extentKmY] },
    grid: { value: [gx, gy] }, pixel: { value: [1 / width, 1 / height] },
    bounds: { value: [data.low, data.range] }, vertical: { value: 0 },
    low: { value: data.min }, high: { value: data.max },
    rightAxis: { value: [0, 0, 0] }, upAxis: { value: [0, 0, 0] }, frontAxis: { value: [0, 0, 0] },
    centre: { value: [0, 0] }, floorKm: { value: 0 }, scale: { value: 0 }, depth: { value: 0 },
    sun: { value: [0, 0] },
  }
  const material = new THREE.ShaderMaterial({ uniforms, side: THREE.DoubleSide,
    vertexShader: '#define VERTEX\n' + shader, fragmentShader: shader })
  const scene = new THREE.Scene()
  const mesh = new THREE.Mesh(geometry, material)
  mesh.frustumCulled = false
  scene.add(mesh)
  return {
    draw(view: PosterView, texture?: ImageBitmap) {
      uniforms.printMode.value = Boolean(texture)
      if (texture && survey.image !== texture) {
        survey.image = texture
        survey.needsUpdate = true
      }
      const camera = posterCamera(frame, view, data.min, data.max)
      uniforms.vertical.value = view.exaggeration / 1000
      uniforms.centre.value = [camera.cx, camera.cy]
      uniforms.rightAxis.value = camera.right
      uniforms.upAxis.value = camera.up
      uniforms.frontAxis.value = camera.front
      uniforms.floorKm.value = camera.floor
      uniforms.scale.value = camera.scale
      uniforms.depth.value = camera.range
      uniforms.sun.value = [Math.sin(radians(view.sun)), Math.cos(radians(view.sun))]
      renderer.render(scene, new THREE.Camera())
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR || gl.drawingBufferWidth !== 1920 ||
        gl.drawingBufferHeight !== 1080) throw new Error('Cannot render terrain')
      return { camera, image: renderer.domElement }
    },
    dispose() {
      geometry.dispose()
      field.dispose()
      survey.dispose()
      material.dispose()
      renderer.dispose()
      renderer.forceContextLoss()
    },
  }
}
