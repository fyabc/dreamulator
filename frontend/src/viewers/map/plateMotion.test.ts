import { describe, expect, it } from 'vitest'
import { movingPlates, plateArrows, plateSamples, plateVelocity } from './plateMotion'
import type { PointProjector } from './types'

const pole = { x: 0, y: -1, z: 0, omega_rad_yr: 2e-8 }
const plate = { id: 'a', euler_pole: pole }
const poles = movingPlates([plate])
const point = (lon: number, lat: number, distance = 0) =>
  ({ lon, lat, plate_id: 'a', distance_to_boundary_km: distance })
const project: PointProjector = Object.assign(
  (...[lon, lat, out, direction]: Parameters<PointProjector>) => {
    if (lon < 0) return false
    Object.assign(out, { x: lon + 100, y: lat + 100, edgeFade: 1 })
    if (direction) { direction.dx = direction.east; direction.dy = -direction.north }
    return true
  }, { epoch: 1 },
)

describe('plate motion', () => {
  it('matches the engine cross product at high latitude and across the dateline', () => {
    const p = { x: 0.3, y: -0.8, z: 0.45, omega_rad_yr: -1.3e-8 }
    for (const lon of [-180, 0, 158.49, 180]) {
      const lat = 65.38
      const a = lon * Math.PI / 180, b = lat * Math.PI / 180
      const x = Math.cos(a) * Math.cos(b), y = Math.sin(b), z = Math.sin(a) * Math.cos(b)
      const vx = p.y * z - p.z * y, vy = p.z * x - p.x * z, vz = p.x * y - p.y * x
      const v = plateVelocity(p, lon, lat)
      expect(v.east / p.omega_rad_yr).toBeCloseTo(-vx * Math.sin(a) + vz * Math.cos(a))
      expect(v.north / p.omega_rad_yr).toBeCloseTo(vy / Math.cos(b))
    }
  })

  it('ignores missing, malformed and stationary rotations', () => {
    expect(movingPlates([{ id: 'a' }, { ...plate, euler_pole: { ...pole, y: NaN } },
      { ...plate, euler_pole: { ...pole, omega_rad_yr: 0 } }]).size).toBe(0)
    expect(plateArrows(plateSamples([point(0, 90)], poles), poles, project, 300, 300, new Map())).toEqual([])
  })

  it('keeps the previous position during a zoom until it leaves the viewport', () => {
    const samples = plateSamples([point(0, 0), point(80, 0), point(120, 0)], poles)
    const anchors = new Map()
    expect(plateArrows(samples, poles, project, 300, 300, anchors)[0].x).toBe(180)
    expect(plateArrows(samples, poles, project, 236, 300, anchors)[0].x).toBe(180)
    expect(plateArrows(samples, poles, project, 150, 300, anchors)[0].x).toBe(100)
  })

  it('chooses one visible interior cell per plate and avoids crowded arrows', () => {
    const all = movingPlates([plate, { ...plate, id: 'b' }])
    const samples = plateSamples([point(-170, 0), point(0, 0), point(1, 0, 120),
      { ...point(15, 0), plate_id: 'b' }], all)
    const arrows = plateArrows(samples, all, project, 300, 300, new Map())
    expect(arrows).toHaveLength(1)
    expect(arrows[0].id).toBe('a')
    expect(arrows[0].x).toBe(101)
    expect(arrows[0].angle).toBeCloseTo(0)
    expect(plateArrows(samples, all, project, 100, 100, new Map())).toEqual([])
  })
})
