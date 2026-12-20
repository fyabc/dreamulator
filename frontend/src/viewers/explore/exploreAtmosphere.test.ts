import { describe, expect, it } from 'vitest'
import { sunDirectionAtElevation, twilightAtmosphere } from './exploreAtmosphere'

describe('explorer twilight atmosphere', () => {
  it('keeps daytime scattering unchanged and fades through twilight', () => {
    const day = twilightAtmosphere(30)
    expect(day.virtualElevationDeg).toBe(30)
    expect(day.lightIntensityScale).toBe(1)
    expect(day.saturationShift).toBe(0)

    const golden = twilightAtmosphere(3)
    expect(golden.virtualElevationDeg).toBe(3)
    expect(golden.lightIntensityScale).toBe(1)
    expect(golden.saturationShift).toBe(0)

    const civil = twilightAtmosphere(-3)
    expect(civil.virtualElevationDeg).toBeGreaterThan(-2)
    expect(civil.virtualElevationDeg).toBeLessThan(-1.5)
    expect(civil.lightIntensityScale).toBeLessThan(0.8)
    expect(civil.lightIntensityScale).toBeGreaterThan(0.2)

    const nautical = twilightAtmosphere(-9)
    expect(nautical.virtualElevationDeg).toBeLessThan(civil.virtualElevationDeg)
    expect(nautical.lightIntensityScale).toBeLessThan(civil.lightIntensityScale)

    const night = twilightAtmosphere(-25)
    expect(night.lightIntensityScale).toBe(0)
    const orbit = twilightAtmosphere(-3, 600)
    expect(orbit.virtualElevationDeg).toBe(-3)
    expect(orbit.lightIntensityScale).toBe(1)
    expect(Number.isFinite(twilightAtmosphere(Number.NaN).elevationDeg)).toBe(true)
  })

  it('remaps the sun elevation while keeping azimuth', () => {
    const lat = 0
    const lon = 0
    const sun: [number, number, number] = [-Math.sin(Math.PI / 180 * 5), Math.cos(Math.PI / 180 * 5), 0]
    const remapped = sunDirectionAtElevation(sun, lat, lon, -1)
    expect(remapped).not.toBeNull()
    const [x, y, z] = remapped!
    // At lat 0 / lon 0 the local up frame is +X, east is +Y, north is +Z.
    expect(x).toBeCloseTo(Math.sin(-Math.PI / 180), 9)
    expect(y).toBeGreaterThan(0.999)
    expect(z).toBeCloseTo(0, 9)
    expect(Math.hypot(x, y, z)).toBeCloseTo(1, 9)
    expect(sunDirectionAtElevation([1, 0, 0], 0, 0, -1)).toBeNull()
  })
})
