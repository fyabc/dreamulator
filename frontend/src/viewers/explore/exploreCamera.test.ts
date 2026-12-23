import { afterEach, expect, it, vi } from 'vitest'
import { Cartesian3, Cartographic, Color, Ellipsoid, type Viewer } from 'cesium'
import { ExploreCameraController } from './exploreCamera'
import { ExploreSkyRenderer } from './exploreSky'

afterEach(() => vi.unstubAllGlobals())

it('starts above the terrain and restores the sampled eye and heading after hidden turns', async () => {
  vi.stubGlobal('window', new EventTarget())
  const ellipsoid = Ellipsoid.WGS84
  const camera = {
    positionCartographic: new Cartographic(0.3, 0.4, 20),
    heading: 1, pitch: -0.15, frustum: { fov: 1 },
    cancelFlight: vi.fn(),
    setView({ destination, orientation }: {
      destination: Cartesian3
      orientation: { heading: number; pitch: number }
    }) {
      this.positionCartographic = ellipsoid.cartesianToCartographic(destination)
      this.heading = orientation.heading
      this.pitch = orientation.pitch
    },
  }
  const controls = { minimumZoomDistance: 20 }
  const viewer = {
    canvas: new EventTarget(), camera,
    scene: { globe: { ellipsoid }, screenSpaceCameraController: controls },
  } as unknown as Viewer
  const controller = new ExploreCameraController(viewer)
  controller.setTerrainSampler(async () => 930)
  controller.startStreet(940)
  expect(camera.positionCartographic.height).toBeCloseTo(941.7)
  expect(controls.minimumZoomDistance).toBe(1.7)
  await Promise.resolve()
  camera.heading = 0.5
  camera.pitch = 0
  controller.update(0)
  expect(camera.positionCartographic.height).toBeCloseTo(931.7)
  expect(camera.positionCartographic.longitude).toBeCloseTo(0.3)
  expect(camera.positionCartographic.latitude).toBeCloseTo(0.4)
  expect(camera.heading).toBeCloseTo(1)
  expect(camera.pitch).toBeCloseTo(-0.15)
  controller.dispose()
  expect(controls.minimumZoomDistance).toBe(20)
})

it('restores default lighting before reveal when the sky is still unavailable', () => {
  const scene = {
    globe: { enableLighting: false }, shadowMap: { enabled: false }, backgroundColor: Color.BLACK,
  }
  const sky = new ExploreSkyRenderer({ scene } as unknown as Viewer, Ellipsoid.WGS84)
  const finish = sky.warmTerrainLighting()
  expect(scene.globe.enableLighting).toBe(true)
  expect(scene.shadowMap.enabled).toBe(true)
  sky.setSky(null)
  finish?.()
  expect(scene.globe.enableLighting).toBe(false)
  expect(scene.shadowMap.enabled).toBe(false)
})
