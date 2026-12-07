import { describe, expect, it } from 'vitest'
import { regridEpsSurface } from './mapSurface'
import { createT21SpectralTables } from './spectralTransform'

const { grid } = createT21SpectralTables(6_371_000)
const columns = grid.longitudesRad.length

describe('EPS map surface', () => {
  it('samples the raster north to south, wraps longitude, and uses the saved sea level', () => {
    const width = 360
    const height = 180
    const elevation = Float32Array.from({ length: width * height }, (_, i) =>
      i < width * height / 2 && (i % width < 20 || i % width >= 340) ? 1 : 0.25)
    const { mask, elevationM } = regridEpsSurface({
      kind: 'raster', width, height, elevation, minM: -500, maxM: 1500, seaLevelM: 250,
    }, grid)

    expect(mask[0]).toBe(0)
    expect(mask[columns / 2 - 1]).toBe(1)
    expect(mask[columns / 2]).toBe(1)
    expect(mask[columns / 2 + 1]).toBe(1)
    expect(mask[grid.points - columns / 2]).toBe(0)
    expect(elevationM[columns / 2]).toBeCloseTo(1250, 10)
    expect(elevationM[0]).toBe(0)
  })

  it('uses the nearest mesh class and averages only land heights by source cell area', () => {
    const lat = grid.latitudesRad[0] * 180 / Math.PI
    const { mask, elevationM } = regridEpsSurface({ kind: 'mesh', samples: Float64Array.from([
      lat, 0, 1, 1, 100,
      lat, -0.1, 3, 1, 500,
      lat, 0.1, 100, 0, -1200,
      -lat, 0, 1, 0, -2500,
    ]) }, grid)
    expect(mask[0]).toBe(1)
    expect(elevationM[0]).toBe(400)
    expect(mask[grid.points - columns]).toBe(0)
    expect(elevationM[grid.points - columns]).toBe(0)
  })
})
