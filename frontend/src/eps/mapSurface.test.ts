import { describe, expect, it } from 'vitest'
import geometry from '../../../src/dreamulator/map/cube_geometry.json'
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

  it('addresses a cube directly even when the nearest site is across a face boundary', () => {
    const cube = { id: geometry.simulation + ':2', face_size: 2, radius_km: 6371, frames: geometry.frames }
    const samples = new Float64Array(24 * 5)
    for (let i = 0; i < 24; i++) samples.set([0, 0, 1, 0, 0], i * 5)
    const north = cube.frames.findIndex(frame => frame[0][2] === 1)
    for (let i = north * 4; i < north * 4 + 4; i++) samples.set([65, 0, 1, 1, 220], i * 5)
    samples.set([grid.latitudesRad[0] * 180 / Math.PI, 0, 1, 0, -10], (north === 0 ? 4 : 0) * 5)
    const surface = { kind: 'mesh' as const, samples, grid: cube }
    const { mask, elevationM } = regridEpsSurface(surface, grid)
    expect(mask[0]).toBe(1)
    expect(elevationM[0]).toBe(220)
    expect(mask[grid.points - 1]).toBe(0)
    expect(() => regridEpsSurface({ ...surface, samples: samples.slice(5) }, grid)).toThrow(/cube size/)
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
