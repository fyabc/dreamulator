import { PerspectiveCamera, Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { computeOrbitPath, earthRadiiToAU } from './scale'
import {
  followStellarAnchor, stellarTrackingId, orbitFrameDirection, orbitFrameNormal, orbitFrameRadius, stellarCloseUpDistance, stellarFrameDistance, stellarNearPlane,
  STELLAR_DEFAULT_NEAR_AU,
} from './stellarCamera'

const moon = {
  semi_major_axis_au: 0.00111165,
  eccentricity: 0.008,
  inclination_deg: 47.2,
  longitude_ascending_node_deg: 137.4,
  argument_of_periapsis_deg: 200,
  mean_anomaly_epoch_deg: 310,
}
const moonRadiusAU = earthRadiiToAU(4.1e-4)

describe('stellar camera framing', () => {
  it('keeps a tiny moon’s near side in front of the clipping plane, even at minimum zoom distance', () => {
    const distance = moonRadiusAU * 1.5
    expect(stellarNearPlane(distance)).toBeGreaterThan(0)
    expect(stellarNearPlane(distance)).toBeLessThan(distance - moonRadiusAU)
    expect(stellarNearPlane(1)).toBe(STELLAR_DEFAULT_NEAR_AU)
  })

  it('backs away from the four-radius close-up on a narrow viewport', () => {
    expect(stellarCloseUpDistance(moonRadiusAU, 50, 1.8)).toBe(moonRadiusAU * 4)
    expect(stellarCloseUpDistance(moonRadiusAU, 50, 0.55)).toBeGreaterThan(moonRadiusAU * 4)
  })

  it.each([1.8, 0.55])('frames the real orbit and primary at aspect %s', (aspect) => {
    const camera = new PerspectiveCamera(50, aspect, STELLAR_DEFAULT_NEAR_AU, 5000)
    const parentRadiusAU = earthRadiiToAU(11)
    const radius = orbitFrameRadius(moon, moonRadiusAU, parentRadiusAU)
    const normal = orbitFrameNormal(moon)
    const from = new Vector3(-normal.z, 0, normal.x).normalize()
    const direction = orbitFrameDirection(from, normal)
    expect(Math.abs(direction.dot(normal))).toBeGreaterThan(0.9)
    camera.position.copy(direction).multiplyScalar(stellarFrameDistance(radius, camera.fov, aspect))
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()

    const path = computeOrbitPath(moon).map((point) => new Vector3(...point))
    for (const point of path) expect(Math.abs(point.dot(normal))).toBeLessThan(1e-12)
    const primarySamples = [-parentRadiusAU, parentRadiusAU].flatMap((edge) => [
      new Vector3(edge, 0, 0), new Vector3(0, edge, 0), new Vector3(0, 0, edge),
    ])
    for (const point of [...path, ...primarySamples]) {
      const projected = point.project(camera)
      expect(Math.max(Math.abs(projected.x), Math.abs(projected.y), Math.abs(projected.z))).toBeLessThan(1)
    }
  })
})

describe('stellar camera tracking', () => {
  it('tracks the primary only when framing an orbit', () => {
    expect(stellarTrackingId('moon', 'center', 'giant')).toBe('moon')
    expect(stellarTrackingId('moon', 'close-up', 'giant')).toBe('moon')
    expect(stellarTrackingId('moon', 'orbit', 'giant')).toBe('giant')
    expect(stellarTrackingId('moon', 'free', 'giant')).toBeUndefined()
    expect(stellarTrackingId(undefined, 'orbit', 'giant')).toBeUndefined()
    expect(stellarTrackingId('star', 'center')).toBe('star')
  })

  it('retains manual framing through an orbit, a time jump and return to epoch', () => {
    const camera = new PerspectiveCamera(50, 1.8, 1e-7, 200)
    const target = new Vector3()
    const offset = new Vector3(0, 0.0001, 0.0002)
    camera.position.copy(offset)
    camera.lookAt(target)
    const path = computeOrbitPath(moon)
    for (const [i, point] of [...path, path[3], path[0]].entries()) {
      const parent = new Vector3(Math.cos(i * 0.003), 0, Math.sin(i * 0.003))
      const anchor = parent.add(new Vector3(...point))
      followStellarAnchor(camera.position, target, anchor)
      camera.updateMatrixWorld()
      const screen = anchor.clone().project(camera)
      expect(Math.hypot(screen.x, screen.y)).toBeLessThan(1e-8)
      expect(target).toEqual(anchor)
      expect(camera.position.clone().sub(target).distanceTo(offset)).toBeLessThan(1e-12)
      if (i === 5) {
        offset.set(0.00015, 0, 0.00012)
        camera.position.copy(target).add(offset)
        camera.lookAt(target)
      }
    }
  })
})
