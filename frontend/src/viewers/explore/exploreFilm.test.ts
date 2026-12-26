import { Cartesian3, type Viewer } from 'cesium'
import { expect, it } from 'vitest'
import { createFilmCamera, filmError, filmFrame } from './exploreFilm'

it('keeps the supplied roll through nadir and orthogonalizes rounded keyframes', () => {
  const poses = [-1e-5, 0, 1e-5].map(y => filmFrame([1e8, 0, 0, -1, y, 0, .001, 1, 1, 60], 16 / 9))
  for (const { direction, up, right, fov } of poses) {
    expect(Cartesian3.dot(direction, up)).toBeCloseTo(0, 10)
    expect(Cartesian3.dot(direction, right)).toBeCloseTo(0, 10)
    expect(Cartesian3.magnitude(up)).toBeCloseTo(1)
    expect(up.y).toBeCloseTo(Math.SQRT1_2)
    expect(Math.tan(fov / 2) * 9 / 16).toBeCloseTo(Math.tan(Math.PI / 6))
  }
  expect(Cartesian3.distance(poses[0].up, poses[2].up)).toBeLessThan(2e-5)
})

it('rejects invalid poses before touching a live camera', () => {
  expect(() => filmFrame([], 1)).toThrow()
  expect(() => filmFrame([1, 2, 3, 1, 0, 0, 1, 0, 0, 60], 1)).toThrow()
  expect(() => filmFrame([1, 2, 3, 1, 0, 0, 0, 1, 0, NaN], 1)).toThrow()
})

it('caps orbital error relative to the body, and releases it near terrain', () => {
  expect(filmError(6e6, 1e9, 3e5, 2)).toBeCloseTo(.025)
  expect(filmError(3e6, 5e8, 1.5e5, 2)).toBeCloseTo(.025)
  expect(filmError(6e6, 1.2e7, 2000, 2)).toBe(2)
  expect(filmError(6e6, 6e6, 2e4, 2)).toBe(2)
})

it('uses a single depth sample in orbit and restores the original sampling near the ground', () => {
  const scene = {
    globe: { ellipsoid: { maximumRadius: 6e6 }, maximumScreenSpaceError: 2 },
    msaaSamples: 4,
    screenSpaceCameraController: {},
  }
  const camera = { frustum: { fov: 1 }, lookAtTransform() {} }
  const pose = createFilmCamera({ scene, camera, canvas: { width: 1280, height: 720 } } as unknown as Viewer)
  for (const [distance, samples] of [[12e6, 1], [6.1e6, 4], [24e6, 1]]) {
    pose([distance, 0, 0, -1, 0, 0, 0, 1, 0, 60])
    expect(scene.msaaSamples).toBe(samples)
  }
})
