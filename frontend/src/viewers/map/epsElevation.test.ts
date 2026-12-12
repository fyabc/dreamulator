import { describe, expect, it } from 'vitest'
import { epsGaussianRows, epsGridValue, epsLapseRates, epsRasterPixel, prepareEpsFineTerrain, prepareEpsLapse } from './epsElevation'

const grid = { latitudeCentersDeg: Float64Array.of(60, 0, -30), longitudeCount: 4, firstLongitudeDeg: 0 }

describe('EPS elevation correction', () => {
  it('wraps longitude and reads EPS texture rows from south to north', () => {
    expect(epsRasterPixel(-90, 180, 2048, 1024)).toEqual({ x: 0, y: 0 })
    expect(epsRasterPixel(90, -180, 2048, 1024)).toEqual({ x: 0, y: 1023 })
    expect(epsRasterPixel(0, 0, 2048, 1024)).toEqual({ x: 1024, y: 512 })
    expect(epsRasterPixel(91, 0, 2048, 1024)).toBeNull()
  })

  it('uses the actual Gaussian latitudes and wraps the interpolation across longitude zero', () => {
    expect(Array.from(epsGaussianRows(grid, 3))).toEqual([2, 1, 0])
    expect(epsGridValue(Float32Array.of(0, 10, 20, 30, 40, 50, 60, 70), 4, 2, 3.5, 0.5)).toBe(35)
  })

  it('recovers a known lapse rate and clamps a temperature inversion or steep fit', () => {
    const elevationM = Float32Array.from({ length: 12 }, (_, cell) => cell % 4 * 500)
    const terrain = { elevationM, land: new Uint8Array(12).fill(1) }
    const regression = prepareEpsLapse(grid, terrain)
    for (const rate of [0.004, 0.015, -0.005]) {
      const temperature = elevationM.map(value => 300 - value * rate)
      for (const fitted of epsLapseRates(temperature, regression)) {
        expect(fitted).toBeCloseTo(Math.max(0, Math.min(0.0098, rate)), 6)
      }
    }
    const flat = prepareEpsLapse(grid, { ...terrain, elevationM: new Float32Array(12) })
    expect(epsLapseRates(new Float32Array(12).fill(270), flat)[0]).toBeCloseTo(0.0065, 6)
  })

  it('uses fine elevation above sea level and leaves the ocean free of bathymetry corrections', () => {
    const model = { elevationM: new Float32Array(12).fill(1000), land: new Uint8Array(12).fill(1) }
    const terrain = prepareEpsFineTerrain(grid, model, {
      elevation: Float32Array.of(1, 0), width: 2, height: 1, minM: -3500, maxM: 2500, seaLevelM: 0,
    })
    expect(terrain.deltaM[2]).toBe(1500)
    expect(terrain.deltaM[2047]).toBe(0)
    expect(terrain.land[2047]).toBe(0)
  })
})
