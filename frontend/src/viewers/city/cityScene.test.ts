import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createGroundDetail } from './cityGroundDetail'
import { createCityScene, polygonGeometry } from './cityScene'
import { moveCityViewport } from './cityViewport'
import { DEFAULT_CITY_LAYERS } from './cityMapRenderer'
import type { CityPlan, CityPoint } from '../../api/city'

describe('city orthographic camera', () => {
  const view = { centerX: 100, centerY: 200, scale: 0.5 }

  it('drags east and down while retaining the north-up projection', () => {
    expect(moveCityViewport(view, 40, 15)).toEqual({ centerX: 20, centerY: 230, scale: 0.5 })
  })

  it('keeps the point under the moving pinch centre at every zoom', () => {
    const moved = moveCityViewport(view, 10, -5, 4, 50, 30)
    expect(moved.centerX + 60 / moved.scale).toBeCloseTo(200)
    expect(moved.centerY - 25 / moved.scale).toBeCloseTo(140)
    expect(moveCityViewport(moved, -10, 5, 0.25, 60, 25)).toEqual(view)
  })
})

it('triangulates concave shapes and holes without changing the input rings', () => {
  const exterior: CityPoint[] = [[0, 0], [5, 0], [5, 3], [3, 3], [3, 5], [0, 5], [0, 0]]
  const hole: CityPoint[] = [[1, 1], [1, 2], [2, 2], [2, 1], [1, 1]]
  const geometry = polygonGeometry([
    { exterior, holes: [hole] },
    { exterior: [[10, 10], [12, 10], [10, 12]] },
  ])
  const indices = geometry.getIndex()!
  const positions = geometry.getAttribute('position')
  const vertex = (i: number) => new THREE.Vector3().fromBufferAttribute(positions, indices.getX(i))
  let area = 0
  for (let i = 0; i < indices.count; i += 3) {
    area += new THREE.Triangle(vertex(i), vertex(i + 1), vertex(i + 2)).getArea()
  }
  expect(area).toBe(21 - 1 + 2)
  expect(exterior).toHaveLength(7)
  expect(hole).toHaveLength(5)
  geometry.dispose()
})

it('reuses buffers during pan, zoom and layer changes and disposes shared strokes once', () => {
  const plan = {
    streets: { lines: [{ class: 'main', points: [[0, 0], [0, 0], [50, 100]], width_m: 14 }] },
    blocks: [], parcels: [], buildings: [],
  } as unknown as CityPlan
  const map = createCityScene(plan)
  const render = vi.fn<(scene: THREE.Scene, camera: THREE.OrthographicCamera) => void>()
  const renderer = { render, setClearColor: vi.fn(), getPixelRatio: () => 2 } as unknown as THREE.WebGLRenderer
  const view = { centerX: 0, centerY: 0, scale: 1 }
  map.draw(renderer, view, 800, 600, DEFAULT_CITY_LAYERS)
  const [scene, camera] = render.mock.calls[0]
  const roads = scene.children as THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>[]
  expect(roads).toHaveLength(2)
  const geometry = roads[0].geometry
  expect(geometry.instanceCount).toBe(1)
  expect(roads[1].geometry).toBe(geometry)
  const dispose = vi.spyOn(geometry, 'dispose')
  map.draw(renderer, moveCityViewport(view, 20, 10, 2), 800, 600, { ...DEFAULT_CITY_LAYERS, roads: false })
  expect(render.mock.calls[1][0]).toBe(scene)
  expect(roads.every(mesh => !mesh.visible && mesh.geometry === geometry)).toBe(true)
  expect(camera.position.toArray()).toEqual([-10, 5, 1])
  expect(camera.right).toBe(200)
  expect(roads[0].material.uniforms.scale.value).toBe(2)
  map.dispose()
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(scene.children).toHaveLength(0)
})

it('draws roads at plan scale above the ground and below buildings, sharing their buffers', () => {
  const lines = [{ points: [[5, 0], [5, 20]] as CityPoint[], widthM: 8 }]
  const ground = createGroundDetail([
    { layer: 'roads', lines, color: '#999999', extraPx: 1.6, minPx: 0 },
    { layer: 'roads', lines, color: '#ffffff', extraPx: 0, minPx: 1.2 },
  ], 5, 10, 100)
  const [casing, fill] = ground.group.children as THREE.Mesh[]
  expect(ground.group.renderOrder).toBeLessThan(0)
  expect(casing.renderOrder).toBeGreaterThan(0)
  expect(fill.renderOrder).toBeGreaterThan(casing.renderOrder)
  expect(fill.geometry).toBe(casing.geometry)
  expect(fill.geometry.getAttribute('metres').getX(0)).toBe(8)
  expect(fill.receiveShadow).toBe(true)
  expect(fill.material).toMatchObject({ depthWrite: false, depthTest: false })
  const release = vi.spyOn(fill.material as THREE.Material, 'dispose')
  ground.dispose()
  expect(release).toHaveBeenCalledOnce()
  fill.geometry.dispose()
})
