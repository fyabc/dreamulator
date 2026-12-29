import { afterEach, expect, it, vi } from 'vitest'
import { Cartesian3, Cartographic, Color, Ellipsoid, type Viewer } from 'cesium'
import { ExploreCameraController } from './exploreCamera'
import { ExploreSkyRenderer } from './exploreSky'

afterEach(() => vi.unstubAllGlobals())

function cameraFixture() {
  vi.stubGlobal('window', new EventTarget())
  const ellipsoid = Ellipsoid.WGS84
  const camera = {
    positionCartographic: new Cartographic(0.3, 0.4, 20),
    get positionWC() { return ellipsoid.cartographicToCartesian(this.positionCartographic) },
    getPickRay: () => undefined,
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
    scene: { globe: { ellipsoid, getHeight: () => undefined }, screenSpaceCameraController: controls },
  } as unknown as Viewer
  const controller = new ExploreCameraController(viewer)
  const pointer = (type: string, id: number, x: number, y = 120, pointerType = 'touch') =>
    viewer.canvas.dispatchEvent(Object.assign(new Event(type), {
      pointerId: id, pointerType, offsetX: x, offsetY: y, button: 0,
    }))
  return { controller, camera, controls, pointer, canvas: viewer.canvas }
}

it('retains a ground observer and lens across a fresh viewer', () => {
  const first = cameraFixture()
  first.controller.startStreet(940)
  first.camera.frustum.fov = 0.7
  const pose = first.controller.snapshot()
  first.controller.dispose()
  const next = cameraFixture()
  next.controller.restore(pose)
  expect(next.controller.regime).toBe('ground')
  expect(next.camera.positionCartographic.height).toBeCloseTo(941.7)
  expect(next.camera.heading).toBeCloseTo(1)
  expect(next.camera.frustum.fov).toBeCloseTo(0.7)
  next.controller.dispose()
})

it('starts above the terrain and restores the sampled eye and heading after hidden turns', async () => {
  const { controller, camera, controls } = cameraFixture()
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

it('zooms the lens without turning and resumes a drag at the remaining finger', () => {
  const { controller, camera, pointer } = cameraFixture()
  controller.startStreet(930)
  const fov = camera.frustum.fov
  pointer('pointerdown', 1, 100)
  pointer('pointerdown', 2, 200)
  pointer('pointermove', 1, 50)
  pointer('pointermove', 2, 250)
  controller.update(0)
  expect(camera.frustum.fov).toBeCloseTo(fov / 2)
  expect(camera.positionCartographic.height).toBeCloseTo(931.7)
  expect(camera.heading).toBeCloseTo(1)
  pointer('pointerup', 2, 250)
  pointer('pointermove', 1, 60)
  controller.update(0)
  expect(camera.heading).toBeCloseTo(1 - 10 * 0.003)
  pointer('pointercancel', 1, 60)
  pointer('pointermove', 1, 180)
  controller.update(0)
  expect(camera.heading).toBeCloseTo(1 - 10 * 0.003)
  controller.dispose()
})

it('pans the orbit on parallel drags, then zooms without changing heading', () => {
  const { controller, camera, pointer } = cameraFixture()
  controller.startStreet(930)
  controller.toggleFirstPerson()
  controller.update(1)
  const pivot = controller.pivotLatLon
  const height = controller.aglM
  const heading = camera.heading
  pointer('pointerdown', 1, 100)
  pointer('pointerdown', 2, 200)
  pointer('pointermove', 1, 130)
  pointer('pointermove', 2, 230)
  controller.update(1)
  expect(controller.pivotLatLon).not.toEqual(pivot)
  expect(controller.aglM).toBeCloseTo(height, 1)
  pointer('pointermove', 1, 155)
  pointer('pointermove', 2, 205)
  pointer('pointerup', 1, 155)
  controller.update(1)
  expect(controller.aglM).toBeCloseTo(2 * height, 0)
  expect(camera.heading).toBeCloseTo(heading)
  controller.dispose()
})

it('discards pending gestures on blur, then still accepts the mouse and wheel', () => {
  const { controller, camera, pointer, canvas } = cameraFixture()
  controller.startStreet(930)
  const fov = camera.frustum.fov
  pointer('pointerdown', 1, 100)
  pointer('pointerdown', 2, 200)
  pointer('pointermove', 2, 250)
  window.dispatchEvent(new Event('blur'))
  controller.update(0)
  expect(camera.frustum.fov).toBe(fov)
  pointer('pointerdown', 3, 50, 120, 'mouse')
  pointer('pointermove', 3, 60, 120, 'mouse')
  pointer('pointerup', 3, 60, 120, 'mouse')
  canvas.dispatchEvent(Object.assign(new Event('wheel'), { deltaY: -100 }))
  controller.update(0)
  expect(camera.heading).toBeCloseTo(0.97)
  expect(camera.frustum.fov).toBeLessThan(fov)
  controller.dispose()
})

it('scales stick motion, clamps diagonal input and stops on release without releasing a key', () => {
  const { camera, controller } = cameraFixture()
  camera.pitch = 0
  camera.heading = 0
  controller.startStreet(930)
  const start = camera.positionCartographic
  controller.setMoveStick(0.5, 0)
  controller.update(0.1)
  const advance = camera.positionCartographic.latitude - start.latitude
  expect(advance * Ellipsoid.WGS84.maximumRadius).toBeCloseTo(0.6, 2)
  controller.setMoveStick(1, 1)
  const mid = camera.positionCartographic
  controller.update(0.1)
  expect((camera.positionCartographic.latitude - mid.latitude) / advance).toBeCloseTo(Math.SQRT2)
  expect(camera.positionCartographic.longitude).toBeGreaterThan(mid.longitude)
  window.dispatchEvent(Object.assign(new Event('keydown'), { code: 'KeyW' }))
  controller.setMoveStick(0, 0)
  const last = camera.positionCartographic
  controller.update(0.1)
  expect((camera.positionCartographic.latitude - last.latitude) / advance).toBeCloseTo(2)
  window.dispatchEvent(Object.assign(new Event('keyup'), { code: 'KeyW' }))
  const stopped = camera.positionCartographic
  controller.update(0.1)
  expect(camera.positionCartographic).toEqual(stopped)
  controller.dispose()
})

it('jumps, lifts off, rises and descends, then drops all movement on blur', () => {
  const { camera, controller } = cameraFixture()
  controller.startStreet(930)
  controller.jump()
  controller.update(0.1)
  expect(camera.positionCartographic.height).toBeGreaterThan(931.7)
  for (let i = 0; i < 20; i++) controller.update(0.1)
  expect(camera.positionCartographic.height).toBeCloseTo(931.7)
  controller.takeOff()
  controller.update(1)
  expect(controller.regime).toBe('fly')
  expect(controller.aglM).toBeCloseTo(5)
  controller.setTouchLift(1)
  controller.update(0.1)
  expect(controller.aglM).toBeCloseTo(8)
  controller.setTouchLift(-1)
  controller.update(0.1)
  expect(controller.aglM).toBeCloseTo(5)
  controller.setMoveStick(0.4, 0.5)
  window.dispatchEvent(new Event('blur'))
  const stopped = camera.positionCartographic
  controller.update(0.1)
  expect(camera.positionCartographic).toEqual(stopped)
  controller.dispose()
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
