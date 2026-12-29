/** Static vector batches in local metres. Camera coordinates are east and north. */
import * as THREE from 'three'
import type { cityTerrain } from './cityTerrain'
import type { CityPlan, CityPoint } from '../../api/city'
import {
  cityBackground, cityBatches, cityWindowBounds,
  type CityBatch, type CityLayerVisibility, type CityLine, type CityPolygon, type CityViewport,
} from './cityMapRenderer'

function contour(points: CityPoint[]) {
  return points.map(([x, y]) => new THREE.Vector2(x, y))
}

export function polygonGeometry(polygons: CityPolygon[]) {
  const positions: number[] = []
  const indices: number[] = []
  for (const { exterior, holes } of polygons) {
    if (!exterior || exterior.length < 3) continue
    const outer = contour(exterior)
    const inner = (holes ?? []).filter(hole => hole.length >= 3).map(contour)
    // ShapeUtils removes duplicate closing vertices. Use its resulting rings for indexing.
    const triangles = THREE.ShapeUtils.triangulateShape(outer, inner)
    const start = positions.length / 3
    for (const point of outer) positions.push(point.x, point.y, 0)
    for (const hole of inner) {
      for (const point of hole) positions.push(point.x, point.y, 0)
    }
    for (const [a, b, c] of triangles) indices.push(start + a, start + b, start + c)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setIndex(indices)
  return geometry
}

// One instanced quad per segment. The vertex shader expands both ends in local
// metres. The fragment shader rounds the caps and covers subpixel strokes.
export const strokeExpansion = `
  attribute vec4 endpoints;
  attribute float metres;
  uniform float scale;
  uniform float extraPx;
  uniform float minPx;
  uniform float pixelRatio;
  varying vec4 stroke;
  vec2 expandStroke() {
    vec2 delta = endpoints.zw - endpoints.xy;
    float len = length(delta);
    vec2 axis = delta / max(len, 1e-8);
    float radius = 0.5 * max(metres * scale + extraPx, minPx);
    float pad = radius + 0.5 / pixelRatio;
    vec2 local = vec2(position.x * (len * scale + 2.0 * pad), position.y * 2.0 * pad);
    vec2 xy = (endpoints.xy + endpoints.zw) * 0.5
      + (local.x * axis + local.y * vec2(-axis.y, axis.x)) / scale;
    stroke = vec4(local, len * scale * 0.5, radius);
    return xy;
  }
`
const strokeVertex = `
  ${strokeExpansion}
  void main() {
    gl_Position = projectionMatrix * modelViewMatrix * vec4(expandStroke(), 0.0, 1.0);
  }
`
const strokeFragment = `
  uniform vec3 ink;
  uniform float pixelRatio;
  varying vec4 stroke;
  void main() {
    float d = length(vec2(max(abs(stroke.x) - stroke.z, 0.0), stroke.y));
    float alpha = clamp((stroke.w - d) * pixelRatio + 0.5, 0.0, min(1.0, 2.0 * stroke.w * pixelRatio));
    gl_FragColor = vec4(ink, alpha);
    #include <colorspace_fragment>
  }
`

function segmentGeometry() {
  const endpoints: number[] = []
  const widths: number[] = []
  function add(points: CityPoint[], width: CityLine['widthM'], closed: boolean) {
    if (!points || points.length < (closed ? 3 : 2)) return
    const end = closed ? points.length : points.length - 1
    for (let i = 0; i < end; i++) {
      const a = points[i]
      const b = points[(i + 1) % points.length]
      if (a[0] === b[0] && a[1] === b[1]) continue
      endpoints.push(a[0], a[1], b[0], b[1])
      widths.push(typeof width === 'number' ? width : width[i])
    }
  }
  function finish() {
    const geometry = new THREE.InstancedBufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0,
    ], 3))
    geometry.setIndex([0, 1, 2, 0, 2, 3])
    geometry.setAttribute('endpoints', new THREE.InstancedBufferAttribute(new Float32Array(endpoints), 4))
    geometry.setAttribute('metres', new THREE.InstancedBufferAttribute(new Float32Array(widths), 1))
    geometry.instanceCount = widths.length
    return geometry
  }
  return { add, finish }
}

export function strokes(batch: CityBatch) {
  const segments = segmentGeometry()
  if ('lines' in batch) {
    for (const line of batch.lines) segments.add(line.points, line.widthM, false)
  } else {
    for (const polygon of batch.polygons) {
      segments.add(polygon.exterior, 0, true)
      for (const hole of polygon.holes ?? []) segments.add(hole, 0, true)
    }
  }
  return segments.finish()
}

export function createCityScene(plan: CityPlan) {
  const scene = new THREE.Scene()
  const footprint = cityWindowBounds(plan)
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
  const scale = { value: 1 }
  const pixelRatio = { value: 1 }
  const meshes: { layer: CityBatch['layer']; mesh: THREE.Mesh<THREE.BufferGeometry, THREE.Material> }[] = []
  const materials = new Map<string, THREE.Material>()
  const geometries = new Set<THREE.BufferGeometry>()
  // All passes share the transparent render queue so outlines stay directly
  // above their own fill, including the sea below land and lakes above roads.
  const settings = { transparent: true, depthTest: false, depthWrite: false, toneMapped: false }
  function add(layer: CityBatch['layer'], geometry: THREE.BufferGeometry, material: THREE.Material) {
    const mesh = new THREE.Mesh(geometry, material)
    mesh.renderOrder = meshes.length
    mesh.frustumCulled = !geometry.hasAttribute('endpoints')
    scene.add(mesh)
    geometries.add(geometry)
    meshes.push({ layer, mesh })
  }
  const lineGeometry = new Map<CityLine[], THREE.BufferGeometry>()
  for (const batch of cityBatches(plan)) {
    if ('polygons' in batch && batch.fill) {
      let material = materials.get(batch.fill)
      if (!material) {
        material = new THREE.MeshBasicMaterial({ ...settings, color: batch.fill, side: THREE.DoubleSide })
        material.forceSinglePass = true
        materials.set(batch.fill, material)
      }
      add(batch.layer, polygonGeometry(batch.polygons), material)
    }
    const color = 'lines' in batch ? batch.color : batch.edge
    if (!color) continue
    const extraPx = 'lines' in batch ? batch.extraPx : batch.edgePx
    const minPx = 'lines' in batch ? batch.minPx : 0
    const key = [color, extraPx, minPx].join(':')
    let material = materials.get(key)
    if (!material) {
      material = new THREE.ShaderMaterial({
        ...settings,
        uniforms: {
          scale, pixelRatio, ink: { value: new THREE.Color(color) },
          extraPx: { value: extraPx }, minPx: { value: minPx },
        },
        vertexShader: strokeVertex, fragmentShader: strokeFragment,
      })
      materials.set(key, material)
    }
    // Both passes of the same road or river reference the same GPU buffer.
    const geometry = ('lines' in batch && lineGeometry.get(batch.lines)) || strokes(batch)
    if ('lines' in batch) lineGeometry.set(batch.lines, geometry)
    add(batch.layer, geometry, material)
  }

  function draw(
    renderer: THREE.WebGLRenderer, view: CityViewport, width: number, height: number,
    layers: CityLayerVisibility, backdrop?: ReturnType<typeof cityTerrain>,
  ) {
    scale.value = view.scale
    pixelRatio.value = renderer.getPixelRatio()
    camera.position.set(view.centerX, view.centerY, 1)
    camera.left = -width / (2 * view.scale)
    camera.right = -camera.left
    camera.top = height / (2 * view.scale)
    camera.bottom = -camera.top
    camera.updateProjectionMatrix()
    for (const { layer, mesh } of meshes) mesh.visible = layer === 'bridges' || layers[layer]
    if (footprint) {
      // Clear outside the verified cut separately. Otherwise the clear colour
      // reads as land, and regional exit roads continue into unknown terrain.
      renderer.setClearColor('#344550')
      if (backdrop) {
        backdrop.update(layers)
        renderer.render(backdrop.mesh, camera)
      } else renderer.clear()
      // Round inward so edge antialiasing cannot expose a sliver of land at sea.
      const ratio = pixelRatio.value
      const inside = (v: number, max: number, high: boolean) =>
        Math.min(max, Math.max(0, (high ? Math.floor : Math.ceil)(v * ratio) / ratio))
      const x = (m: number, high = false) => inside(width / 2 + (m - view.centerX) * view.scale, width, high)
      const y = (m: number, high = false) => inside(height / 2 + (m - view.centerY) * view.scale, height, high)
      const left = x(footprint.minX), bottom = y(footprint.minY)
      renderer.setScissor(left, bottom, Math.max(0, x(footprint.maxX, true) - left),
        Math.max(0, y(footprint.maxY, true) - bottom))
      renderer.setScissorTest(true)
    }
    renderer.setClearColor(cityBackground(plan, layers))
    renderer.render(scene, camera)
    if (footprint) renderer.setScissorTest(false)
  }

  return {
    draw,
    dispose() {
      for (const geometry of geometries) geometry.dispose()
      for (const material of materials.values()) material.dispose()
      scene.clear()
    },
  }
}
