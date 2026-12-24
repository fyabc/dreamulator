import { describe, expect, it } from 'vitest'
import type { Material } from 'cesium'
import { updateGroundDetailCamera } from './groundDetail'

const deg = Math.PI / 180
const radius = 6816970
const camera = { longitude: -9.770171 * deg, latitude: 29.295197 * deg, height: 5.28 }
const half = 1680
const dLat = half / radius
const dLon = dLat / Math.cos(camera.latitude)
const rect = {
  west: camera.longitude - dLon, east: camera.longitude + dLon,
  south: camera.latitude - dLat, north: camera.latitude + dLat,
}

function setup() {
  const cityUV = { x: 0, y: 0, z: 0, w: 0 }
  const u_cameraGeo = { ...cityUV }
  const material = { uniforms: { cityUV, u_cameraGeo, u_anchorMeters: { x: 0, y: 0 } } } as Material
  return { material, uv: cityUV, geo: u_cameraGeo }
}

describe('camera-relative ground masks', () => {
  it('keeps the 050858 street centred with float32 shader inputs', () => {
    const { material, uv, geo } = setup()
    updateGroundDetailCamera(material, camera, radius, rect)
    const f = Math.fround
    // Sample the main street, 15 metres east and slightly south of the observer.
    const east = 15, north = -15 * 15.4 / 322.5
    const u = f(f(uv.x) + f(f(east * f(geo.z)) * f(uv.z)))
    const v = f(f(uv.y) + f(f(north * f(geo.w)) * f(uv.w)))
    expect((u - 0.5) * 2 * half).toBeCloseTo(east, 3)
    expect((v - 0.5) * 2 * half).toBeCloseTo(north, 3)
  })

  it('keeps the same origin across the date line and clears it on exit', () => {
    const { material, uv, geo } = setup()
    const edge = { ...rect, west: Math.PI - dLon, east: -Math.PI + dLon }
    updateGroundDetailCamera(material, { ...camera, longitude: -Math.PI }, radius, edge)
    expect(uv.x).toBeCloseTo(0.5)
    expect(uv.z).toBeCloseTo(1 / (2 * dLon))
    updateGroundDetailCamera(material, { ...camera, longitude: Math.PI - 1.1 * dLon }, radius, edge)
    expect(uv.x).toBeCloseTo(-0.05)
    updateGroundDetailCamera(material, camera, radius)
    expect(uv).toEqual({ x: 0, y: 0, z: 0, w: 0 })
    expect(geo.x).toBe(camera.longitude)
    expect(geo.y).toBe(camera.latitude)
  })
})
