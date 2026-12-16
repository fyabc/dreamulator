import { describe, expect, it } from 'vitest'
import { buildSkirtGeometry } from './skirtGeometry'

const base = {
  lat0: 0, lon0: 0, spanKm: 10, spanKmY: 10, ringKm: 15,
  seaLevelM: 0, unitM: 1000, exaggeration: 1, radiusKm: 6371,
  heightAt: () => 1000,
}

describe('buildSkirtGeometry', () => {
  it('builds a circular ring from the inscribed inner radius out to span plus ring', () => {
    const geo = buildSkirtGeometry(base)
    const pos = geo.attributes.position
    let minR = Infinity
    let maxR = 0
    for (let k = 0; k < pos.count; k++) {
      const r = Math.hypot(pos.getX(k), pos.getZ(k))
      minR = Math.min(minR, r)
      maxR = Math.max(maxR, r)
    }
    // Inner boundary = window rectangle (5 km at axes), outer = corner + ring.
    expect(minR).toBeCloseTo(5, 1)
    expect(maxR).toBeCloseTo(Math.hypot(5, 5) + 15, 1)
    expect(geo.index).not.toBeNull()
    expect(geo.index!.count % 3).toBe(0)
    geo.dispose()
  })

  it('curves the far ground below the horizon (curvature drop-off)', () => {
    const geo = buildSkirtGeometry(base)
    const pos = geo.attributes.position
    let innerY = -Infinity
    let outerY = Infinity
    for (let k = 0; k < pos.count; k++) {
      const r = Math.hypot(pos.getX(k), pos.getZ(k))
      if (r < 5.1) innerY = Math.max(innerY, pos.getY(k))
      if (r > 21.5) outerY = Math.min(outerY, pos.getY(k))
    }
    // Constant 1000 m raster: inner edge at 1 km, outer edge dropped by curvature.
    expect(innerY).toBeCloseTo(1, 3)
    expect(outerY).toBeLessThan(innerY - 0.02)
    geo.dispose()
  })

  it('carries equirectangular UVs per position and stays within the mesh budget', () => {
    const geo = buildSkirtGeometry(base)
    expect(geo.attributes.uv.count).toBe(geo.attributes.position.count)
    const uv = geo.attributes.uv
    for (let k = 0; k < uv.count; k++) {
      expect(uv.getY(k)).toBeGreaterThanOrEqual(0)
      expect(uv.getY(k)).toBeLessThanOrEqual(1)
    }
    expect(geo.attributes.position.count).toBeLessThanOrEqual(128 * 128)
    geo.dispose()
  })

  it('honours the scene unit scale and vertical exaggeration', () => {
    const geo = buildSkirtGeometry({ ...base, unitM: 1, exaggeration: 2 })
    const pos = geo.attributes.position
    let maxR = 0
    let innerY = -Infinity
    for (let k = 0; k < pos.count; k++) {
      maxR = Math.max(maxR, Math.hypot(pos.getX(k), pos.getZ(k)))
      if (Math.hypot(pos.getX(k), pos.getZ(k)) < 5100) innerY = Math.max(innerY, pos.getY(k))
    }
    expect(maxR).toBeCloseTo((Math.hypot(5, 5) + 15) * 1000, -1)
    expect(innerY).toBeCloseTo(2000, 0)
    geo.dispose()
  })
})
