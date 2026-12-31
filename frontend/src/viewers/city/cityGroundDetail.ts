import * as THREE from 'three'
import type { CityBatch, CityLine } from './cityMapRenderer'
import { polygonGeometry, strokeExpansion, strokes } from './cityScene'
import { PLAZA_GLSL } from './cityPaving'
import { plazaInlay } from './cityMapRenderer'

/** Project the plan's vector passes onto the lit ground. They share its depth
 * and receive building shadows, but never compete with each other for depth. */
export function createGroundDetail(batches: CityBatch[], centerX: number, centerY: number, span: number, multisample = false) {
  const group = new THREE.Group()
  // Draw the opaque ground (order 0 in this group), then its ink, then buildings.
  group.renderOrder = -1
  const shared = new Map<CityLine[], THREE.BufferGeometry>()
  const materials: THREE.MeshLambertMaterial[] = []
  const center = new THREE.Vector2(centerX, centerY)
  const inlay = new THREE.Vector3(...plazaInlay(batches))

  function add(geometry: THREE.BufferGeometry, color: string, edgePx?: number, paving = false) {
    const line = edgePx !== undefined
    const material = new THREE.MeshLambertMaterial({ color, depthTest: false, depthWrite: false })
    material.alphaToCoverage = line && multisample
    material.customProgramCacheKey = () => line ? 'city-stroke' : paving ? 'city-paving' : 'city-fill'
    material.onBeforeCompile = shader => {
      shader.uniforms.planCenter = { value: center }
      if (paving) shader.uniforms.plazaInlay = { value: inlay }
      shader.uniforms.halfSpan = { value: span / 2 }
      if (line) {
        // At a reference scale of one pixel per metre, casings have a
        // fixed physical width. Do not widen distant streets to a pixel.
        shader.uniforms.scale = { value: 1 }
        shader.uniforms.extraPx = { value: edgePx }
        shader.uniforms.minPx = { value: 0 }
        shader.uniforms.pixelRatio = { value: 1 }
      }
      shader.vertexShader = `
        uniform vec2 planCenter;
        varying vec2 groundXY;
        ${line ? strokeExpansion : ''}
      ` + shader.vertexShader.replace('#include <begin_vertex>', `
        groundXY = ${line ? 'expandStroke()' : 'position.xy'} - planCenter;
        vec3 transformed = vec3(groundXY, 0.);
      `)
      if (material.alphaToCoverage) {
        // Feather the edge over one projected pixel, even at grazing angles.
        shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `
          float edge = stroke.w - length(vec2(max(abs(stroke.x) - stroke.z, 0.), stroke.y));
          diffuseColor.a = clamp(0.5 + edge / max(fwidth(edge), 1e-5), 0., 1.);
          #include <opaque_fragment>
        `)
      }
      shader.fragmentShader = `
        ${paving ? 'uniform vec2 planCenter; uniform vec3 plazaInlay;' + PLAZA_GLSL : ''}
        varying vec2 groundXY;
        uniform float halfSpan;
        ${line ? 'varying vec4 stroke;' : ''}
      ` + shader.fragmentShader.replace('#include <clipping_planes_fragment>', `
        #include <clipping_planes_fragment>
        ${paving ? 'diffuseColor.rgb = pow((plazaStone(groundXY + planCenter, plazaInlay) + 0.055) / 1.055, vec3(2.4));' : ''}
        if (max(abs(groundXY.x), abs(groundXY.y)) > halfSpan) discard;
        ${line && !material.alphaToCoverage ? 'if (length(vec2(max(abs(stroke.x) - stroke.z, 0.), stroke.y)) > stroke.w) discard;' : ''}
      `)
    }
    if (!geometry.hasAttribute('normal')) {
      const normals = new Float32Array(3 * geometry.getAttribute('position').count)
      for (let i = 2; i < normals.length; i += 3) normals[i] = 1
      geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
    }
    const mesh = new THREE.Mesh(geometry, material)
    mesh.rotation.x = -Math.PI / 2
    mesh.frustumCulled = false // The vertex shader applies the local origin.
    mesh.receiveShadow = true
    mesh.renderOrder = group.children.length + 1
    group.add(mesh)
    materials.push(material)
  }

  for (const batch of batches) {
    if ('lines' in batch) {
      const geometry = shared.get(batch.lines) ?? strokes(batch)
      shared.set(batch.lines, geometry)
      add(geometry, batch.color, batch.extraPx)
    } else {
      if (batch.fill) add(polygonGeometry(batch.polygons), batch.fill, undefined, batch.paving)
      if (batch.edge) add(strokes(batch), batch.edge, batch.edgePx)
    }
  }
  return {
    group,
    // The viewer owns geometry disposal for the entire scene.
    dispose() { for (const material of materials) material.dispose() },
  }
}
