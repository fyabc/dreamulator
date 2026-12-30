import geometry from '../../../../src/dreamulator/map/cube_geometry.json' with { type: 'json' }
import { encode } from '@msgpack/msgpack'
import { describe, expect, it } from 'vitest'
import { decodeWorldTerrainSource, prepareWorldTerrainSource } from './worldTerrainSource'

const bytes = (value: unknown) => Uint8Array.from(encode(value)).buffer
const field = (...values: number[]) => new Uint8Array(Float64Array.from(values).buffer)
const packet = { version: 1, cells: 2, positions: field(1, 0, 0, -1, 0, 0), native: null, fields: {
  elevation_m: field(100, 500), temperature_mean_c: field(10, 30), temperature_std_c: field(1, 2),
  precipitation_total_mm: field(1000, 500), precipitation_cv_pct: field(20, 40),
} }
const window = { centerLat: 0, centerLon: 0, radiusKm: 6371, extentKmX: 46, extentKmY: 46,
  projection: 'azimuthal_equidistant' as const }

describe('scientific TD assets', () => {
  it('distinguishes missing climate from truncated or invalid fields', () => {
    expect(decodeWorldTerrainSource(bytes(null))).toBeNull()
    expect(() => decodeWorldTerrainSource(bytes({ ...packet, positions: field(1, 2) }))).toThrow('length')
    expect(() => decodeWorldTerrainSource(bytes({ ...packet, fields: { ...packet.fields, precipitation_cv_pct: field(-1, 0) } }))).toThrow('value')
  })

  it('samples the selected CVT cell and corrects native elevation before conditioning', () => {
    const meshOnly = prepareWorldTerrainSource(decodeWorldTerrainSource(bytes(packet))!, window, null)
    const native = prepareWorldTerrainSource(decodeWorldTerrainSource(bytes({ ...packet, native: 'a'.repeat(64) }))!,
      window, { width: 2, height: 1, values: Float64Array.of(350, 350) })
    expect(meshOnly.elevation.values).toEqual(Float32Array.of(100, 100, 100, 100))
    expect(native.elevation.values).toEqual(Float32Array.of(350, 350, 350, 350))
    // Sea-level temperature references the conditioning cell elevation (canonical
    // truth-cell): truth 350 m for native, mesh 100 m for mesh-only. lapse(1000 mm)
    // = -0.005 °C/m, so T_sea = 10 + 0.005*350 = 11.75 vs 10 + 0.005*100 = 10.5.
    expect(meshOnly.climate?.temperature_mean_c[0]).toBe(10.5)
    expect(native.climate?.temperature_mean_c[0]).toBe(11.75)
    expect(native.climate?.precipitation_total_mm[0]).toBe(1000)
  })

  it('samples cube rows across both equatorial axes without a point table', () => {
    const grid = { id: geometry.simulation + ':2', face_size: 2, radius_km: 6371, frames: geometry.frames }
    const values = field(...Array.from({ length: 24 }, (_, i) => i + 1))
    const cube = { version: 2, cells: 24, grid, native: null,
      fields: Object.fromEntries(Object.keys(packet.fields).map(key => [key, values])) }
    const input = decodeWorldTerrainSource(bytes(cube))!
    expect(prepareWorldTerrainSource(input, window, null).elevation.values).toEqual(Float32Array.of(1, 2, 3, 4))
    expect(() => decodeWorldTerrainSource(bytes({ ...cube, grid: { ...grid, face_size: 3 } }))).toThrow('grid')
    expect(() => decodeWorldTerrainSource(bytes({ ...cube, grid: undefined }))).toThrow('grid')
  })

  it('prepares a rectangular conditioning grid', () => {
    const rectWindow = { ...window, extentKmX: 92, extentKmY: 46 }
    const grid = prepareWorldTerrainSource(decodeWorldTerrainSource(bytes(packet))!, rectWindow, null)
    expect(grid.elevation.width).toBe(4)
    expect(grid.elevation.height).toBe(2)
    expect(grid.elevation.values.length).toBe(8)
  })
})
