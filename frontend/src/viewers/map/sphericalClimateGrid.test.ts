import { describe, expect, it } from 'vitest'
import { downscaledClimatePixels, prepareClimateRaster, renderClimateRaster } from './climateDownscale'
import { sphericalClimateGrid } from './sphericalClimateGrid'
import type { VoronoiCell } from './types'
import { temperatureColor } from './utils/colorScales'

describe('spherical scalar reconstruction', () => {
  it('agrees with a full spherical distance scan near the poles and across the date line', () => {
    const n = 240, width = 53, height = 27
    const lon = Float64Array.from({ length: n }, (_, i) => (i * 137.508) % 360 - 180)
    const lat = Float64Array.from(lon, (_, i) => Math.asin(1 - 2 * (i + 0.5) / n) * 180 / Math.PI)
    const values = Float64Array.from(lon, (_, i) => i % 9 === 1 ? NaN : (i * 19) % 101)
    const grid = sphericalClimateGrid({ lat, lon, values, correction: null }, width, height)
    const rad = Math.PI / 180
    const radius = 1.5 * Math.sqrt(4 * Math.PI / n)
    for (const y of [0, 2, 13, 21, 26]) {
      const phi = Math.PI / 2 - (y + 0.5) * Math.PI / height
      for (const x of [0, 1, 25, 33, 52]) {
        const lambda = (x + 0.5) * 2 * Math.PI / width - Math.PI
        let sum = 0, norm = 0
        for (let i = 0; i < n; i++) {
          if (!Number.isFinite(values[i])) continue
          const halfChord2 = Math.sin((lat[i] * rad - phi) / 2) ** 2 +
            Math.cos(phi) * Math.cos(lat[i] * rad) * Math.sin((lon[i] * rad - lambda) / 2) ** 2
          const taper = Math.max(0, 1 - halfChord2 / Math.sin(radius / 2) ** 2)
          const weight = taper ** 3 / (halfChord2 + Math.sin(radius / 6) ** 2)
          sum += weight * values[i]
          norm += weight
        }
        expect(grid.values[y * width + x]).toBeCloseTo(sum / norm, 4)
      }
    }
  })

  it('preserves bounds between nearby centres and leaves unsupported gaps empty', () => {
    const values = new Float64Array(400).fill(NaN)
    values.set([0, 100])
    const lon = new Float64Array(400), lat = new Float64Array(400)
    lon.set([-5, 5])
    const grid = sphericalClimateGrid({ lon, lat, values, correction: null }, 181, 91)
    const centre = 45 * 181 + 90
    expect(grid.values[centre]).toBeCloseTo(50, 4)
    expect(grid.values[centre - 1]).toBeLessThan(50)
    expect(grid.values[centre + 1]).toBeGreaterThan(50)
    expect(grid.values[centre - 30]).toBeNaN()
    expect(grid.values.every(v => Number.isNaN(v) || (v >= 0 && v <= 100.0001))).toBe(true)
  })

  it('uses the same weights for temperature and terrain, preserving a lapse-only gradient', () => {
    const cells = [
      { id: 8, lat: 0, lon: -45, elevation: 100, temperature_C: 19.5, precipitation_mm: 1000 },
      { id: 900, lat: 0, lon: 45, elevation: 1100, temperature_C: 14.5, precipitation_mm: 1000 },
    ] as VoronoiCell[]
    const native = { width: 4, height: 1, elevation: Float32Array.of(0.25, 0.5, 0.75, 1),
      minM: 0, maxM: 2000, seaLevelM: 0 }
    const ids = Uint32Array.of(8, 8, 900, 900)
    const job = prepareClimateRaster('temperature', cells, ids, 4, 1, 4, 1, 0, native, null, null)!
    const pixels = renderClimateRaster(structuredClone(job))
    expect(Array.from(pixels)).toEqual([17.5, 15, 12.5, 10].flatMap(v => [...temperatureColor(v), 255]))
    expect(job.cellIds).toBe(ids)
    expect(job.terrain?.elevation).toBe(native.elevation)
  })

  it('keeps months distinct and preserves monthly precipitation gaps', () => {
    const cells = [0, 1, 2, 3].map(id => ({ id, lat: 0, lon: id * 90 - 135, elevation: -1 })) as VoronoiCell[]
    const data = { numCells: 4, months: 2, tMonthly: new Float32Array(8),
      pMonthly: Float32Array.of(0, 80, 0, NaN, 0, 400, 0, 100), temperatureRangeC: [0, 0] as [number, number],
      precipitationRangeMm: [0, 400] as [number, number] }
    const render = (month: number) => downscaledClimatePixels('precipitation', cells, Uint32Array.of(0, 1, 2, 3),
      4, 1, 4, 1, 0, null, data, month)!
    expect(render(0)[7]).toBe(255)
    expect(render(1)[7]).toBe(0)
    expect(render(1).slice(0, 3)).not.toEqual(render(0).slice(0, 3))
  })
})
