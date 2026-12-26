import type { Globe } from 'cesium'
import scattering from '@cesium/engine/Source/Shaders/AtmosphereCommon.js?raw'
import { describe, expect, it } from 'vitest'
import { FOG_TOP_M, SCATTER_FULL_M, nearHaze, stableGroundScattering, sunDirectionAtElevation, twilightAtmosphere } from './exploreAtmosphere'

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

it('ends visual fog before orbital scattering can split neighbouring tiles', () => {
  expect(nearHaze(2)).toBe(0.22)
  expect(nearHaze(FOG_TOP_M * 0.75)).toBeCloseTo(0.11)
  expect(FOG_TOP_M).toBeLessThan(SCATTER_FULL_M)
  for (const h of [FOG_TOP_M, SCATTER_FULL_M, 110_000, 1_000_000]) {
    expect(nearHaze(h)).toBe(0)
  }
})

it('keeps the installed Cesium ground quadrature uniform on both shader paths', () => {
  const pair = () => ({ sources: [scattering, 'unrelated material'] })
  const shaders = { baseVertexShaderSource: pair(), baseFragmentShaderSource: pair() }
  const globe = { _surfaceShaderSet: shaders } as unknown as Globe
  stableGroundScattering(globe)
  stableGroundScattering(globe)
  for (const { sources } of Object.values(shaders)) {
    expect(sources[0]).toContain('float w_inside_atmosphere = 0.0;')
    expect(sources[0]).not.toContain('czm_approximateTanh(x_o_a)')
    expect(sources[1]).toBe('unrelated material')
  }
})
