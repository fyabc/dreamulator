import * as THREE from 'three'
import type { CityPlan } from '../../api/city'
import type { RegionGround } from '../packs/regionGround'
import { cityBackground, cityWindowBounds, DEFAULT_CITY_LAYERS, RIVER_FILL, type CityLayerVisibility } from './cityMapRenderer'

/** The regional grid is north-up, in kilometres from the window centre.
 * Render it behind the city, leaving the original plan and its picking untouched. */
export function cityTerrain(plan: CityPlan, terrain: RegionGround, origin?: { x: number; y: number }) {
  const cut = cityWindowBounds(plan)
  const grid = terrain.levels.find(l => l.tier === '90m')
  if (!cut || !grid) return
  const { width, height, left, top, alpha, values, low, quantum } = grid
  const step = grid.step * 1000
  const x = (cut.minX + cut.maxX) / 2
  const y = (cut.minY + cut.maxY) / 2
  const half = (cut.maxX - cut.minX) / 2
  const cx = x + (left + width / 2) * step
  const cy = y - (top + height / 2) * step
  // R is water membership, G is relief shading, A is the actual sample footprint.
  const pixels = new Uint8Array(width * height * 4)
  for (let i = 0; i < values.length; i++) {
    if (!alpha[i]) continue
    const col = i % width, row = Math.floor(i / width)
    const u = (col + .5) / width, v = (row + .5) / height
    const wet = grid.seaAt?.(u, v) || grid.lakeAt?.(u, v)
    const east = col + 1 < width && alpha[i + 1] ? values[i + 1] : values[i]
    const south = row + 1 < height && alpha[i + width] ? values[i + width] : values[i]
    const slope = (east + south - 2 * values[i]) * quantum / step
    pixels[4 * i] = wet ? 255 : 0
    pixels[4 * i + 1] = Math.round(128 + 127 * Math.tanh(slope))
    pixels[4 * i + 3] = 255
  }
  const texture = new THREE.DataTexture(pixels, width, height)
  texture.flipY = true
  texture.magFilter = texture.minFilter = THREE.LinearFilter
  texture.needsUpdate = true
  const material = origin
    ? new THREE.MeshLambertMaterial({ map: texture })
    : new THREE.MeshBasicMaterial({ map: texture })
  const land = new THREE.Color(), water = new THREE.Color(RIVER_FILL)
  const showWater = { value: true }, showRelief = { value: true }
  function update(layers: CityLayerVisibility) {
    land.set(cityBackground(plan, layers))
    showWater.value = layers.water
    showRelief.value = layers.surroundings
  }
  update(DEFAULT_CITY_LAYERS)
  // Use the registered cut, not the building bounds. Depth precision alone
  // cannot separate these surfaces reliably from a distant orbit camera.
  const gridUV = new THREE.Vector4(-left / width, 1 + top / height, width * step, height * step)
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, {
      gridUV: { value: gridUV }, halfCut: { value: half }, pitch: { value: step },
      dryColor: { value: land }, wetColor: { value: water }, showWater, showRelief,
    })
    shader.fragmentShader = `
      uniform vec4 gridUV;
      uniform float halfCut, pitch;
      uniform vec3 dryColor, wetColor;
      uniform bool showWater, showRelief;
    ` + shader.fragmentShader.replace('#include <map_fragment>', `
      vec2 d = abs((vMapUv - gridUV.xy) * gridUV.zw);
      float distanceToPlan = max(d.x,d.y) - halfCut;
      ${origin ? 'if (distanceToPlan < -1.) discard;' : ''}
      vec4 context = texture2D(map, vMapUv);
      if (context.a < 0.5) discard;
      vec2 r = vec2(pitch * .5) / gridUV.zw;
      float wet = (texture2D(map, vMapUv + r).r + texture2D(map, vMapUv - r).r +
        texture2D(map, vMapUv + vec2(r.x,-r.y)).r + texture2D(map, vMapUv - vec2(r.x,-r.y)).r +
        4. * context.r) / 8.;
      float aa = max(fwidth(wet), 0.015);
      float coverage = showWater ? smoothstep(.5-aa*.5, .5+aa*.5, wet) : 0.;
      float blend = smoothstep(0., halfCut * .5, distanceToPlan);
      float light = showRelief ? 1. + (context.g - .502) * .7 * blend : 1.;
      diffuseColor.rgb = mix(dryColor * light, wetColor, coverage);
    `)
  }
  const geometry = new THREE.PlaneGeometry(width * step, height * step,
    origin ? Math.min(width, 256) : 1, origin ? Math.min(height, 256) : 1)
  const mesh = new THREE.Mesh(geometry, material)
  if (origin) {
    const vertices = geometry.attributes.position
    // The city is a flat planning surface. Ease into the surrounding relief
    // outside its boundary and keep the sea on the same plane as the port.
    for (let i = 0; i < vertices.count; i++) {
      const u = geometry.attributes.uv.getX(i), v = 1 - geometry.attributes.uv.getY(i)
      const k = Math.min(height - 1, Math.floor(v * height)) * width + Math.min(width - 1, Math.floor(u * width))
      const dist = Math.max(Math.abs(vertices.getX(i) + cx - x), Math.abs(vertices.getY(i) + cy - y)) - half
      const weight = THREE.MathUtils.smoothstep(dist, 0, half)
      const z = low + quantum * values[k] - (plan.anchor.elevation_m ?? 0)
      const relief = alpha[k] && !pixels[4 * k] ? Math.max(0, z) * weight : 0
      vertices.setZ(i, relief - (dist < 0 ? 1 : 0))
    }
    geometry.computeVertexNormals()
    mesh.rotation.x = -Math.PI / 2
    mesh.position.set(cx - origin.x, 0, origin.y - cy)
  } else {
    mesh.position.set(cx, cy, 0)
  }
  return {
    mesh, update,
    dispose() { geometry.dispose(); texture.dispose(); material.dispose() },
  }
}
