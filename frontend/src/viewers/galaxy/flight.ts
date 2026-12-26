import * as THREE from 'three'
import type { GalaxyNeighborhood } from '../../api/client'
import { buildNeighborhood, seededRand } from '../cosmicGeometry'
import { createGalaxy, createStarPoints } from './galaxy'

// A faint photographic background, separate from the catalogue neighbours.
function background(seed: number) {
  const random = seededRand(seed)
  const positions: number[] = []
  const colors: number[] = []
  for (let i = 0; i < 22000; i++) {
    const angle = random() * 2 * Math.PI
    const y = random() * 2 - 1
    const r = Math.sqrt(1 - y * y)
    const light = .12 + .88 * random() ** 5
    positions.push(22000 * r * Math.sin(angle), 22000 * y, 22000 * r * Math.cos(angle))
    colors.push(light * .85, light * .92, light)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  return geometry
}

/** Render a galaxy approach from a Vite recording page. The stellar shot
 * starts at 12 s. Keep the remaining stars as an overlay until 16.5 s.
 * The caller owns the renderer and reads its canvas immediately after render. */
export function createGalaxyFlight(data: GalaxyNeighborhood, renderer: THREE.WebGLRenderer) {
  const scene = new THREE.Scene()
  const { width, height } = renderer.domElement
  const camera = new THREE.PerspectiveCamera(42, width / height, .1, 40000)
  const galaxy = createGalaxy(data, 'film')
  const { nbGeo } = buildNeighborhood(data)
  const neighbors = createStarPoints(nbGeo, 'neighbors', 14)
  const field = createStarPoints(background(data.seed), 'field', 6)
  const anchor = new THREE.BufferGeometry()
  anchor.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3))
  anchor.setAttribute('color', new THREE.Float32BufferAttribute([1, .8, .58], 3))
  const host = createStarPoints(anchor, 'host', 49)
  scene.add(galaxy.group, neighbors, field, host)
  const color = new THREE.Color()
  scene.background = color
  const { smoothstep } = THREE.MathUtils

  function render(time: number) {
    const t = Math.min(time, 12)
    const dissolve = 1 - smoothstep(time, 12, 12.5)
    color.setHex(0x03030b).multiplyScalar(dissolve)
    const aim = galaxy.center.clone().multiplyScalar(1 - smoothstep(t, 0, 7.6))
    const theta = -.18 + 1.22 * smoothstep(t, -1, 12)
    const phi = .90 - .79 * smoothstep(t, 0, 11)
    const direction = new THREE.Vector3(Math.sin(theta) * Math.cos(phi), Math.sin(phi), Math.cos(theta) * Math.cos(phi))
    const distance = galaxy.radius * (2.896 - .182 * smoothstep(t, 1, 6)) * Math.exp(
      -.082 * t - .25 * (t - 2.9) * smoothstep(t, 2.9, 6) - .68 * (t - 7.25) * smoothstep(t, 7.25, 10.5),
    )
    camera.position.copy(aim).addScaledVector(direction, distance)
    camera.lookAt(aim)
    camera.rotateZ(.09 - .23 * smoothstep(t, 0, 11))
    const arm = 1 - smoothstep(t, 7.65, 10.9)
    const fade = 1 - smoothstep(time, 10.6, 16.5)
    galaxy.setOpacity(1 - smoothstep(t, 5.55, 8.35), arm * (.48 + 1.25 * smoothstep(t, 4, 7)), arm * 1.34)
    neighbors.material.uniforms.fade.value = smoothstep(t, 7.65, 9.65) * fade * 2.4
    field.material.uniforms.fade.value = 1.22 * fade
    host.material.uniforms.fade.value = smoothstep(t, 6.1, 9.8) * 1.6 * dissolve
    renderer.render(scene, camera)
  }

  function dispose() {
    galaxy.dispose()
    for (const layer of [neighbors, field, host]) {
      layer.geometry.dispose()
      layer.material.dispose()
    }
  }

  return { render, dispose }
}
