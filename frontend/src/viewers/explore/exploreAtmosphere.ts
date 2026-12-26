import type { Globe } from 'cesium'

/** Cesium's ground scattering changes step counts per ray as the entry
 * distance crosses one atmosphere thickness. On descent this draws a ring
 * around nadir. Keep the shader's own outer-space quadrature for the whole
 * globe. Cesium exposes no sampling option; isolate the version-dependent
 * hook here and leave unrelated shader versions unchanged. */
export function stableGroundScattering(globe: Globe) {
  type Source = { sources: string[] }
  const shaders = (globe as unknown as { _surfaceShaderSet?: {
    baseVertexShaderSource: Source
    baseFragmentShaderSource: Source
  } })._surfaceShaderSet
  if (!shaders) return
  for (const shader of [shaders.baseVertexShaderSource, shaders.baseFragmentShaderSource]) {
    if (!shader?.sources) continue
    shader.sources = shader.sources.map(source => source.replace(
      'float w_inside_atmosphere = 1.0 - 0.5 * (1.0 + czm_approximateTanh(x_o_a));',
      'float w_inside_atmosphere = 0.0;',
    ))
  }
}

/**
 * Twilight atmosphere model for the explorer.  Cesium's physical sky
 * scattering already produces sunset colours while the sun is above the
 * horizon, but its opacity fades almost immediately once the sun drops below
 * it (no multiple scattering).  This module keeps a low virtual sun elevation
 * for the sky-atmosphere lighting and fades the scattering intensity through
 * civil, nautical and astronomical twilight.
 */

export interface TwilightAtmosphereState {
  /** Real sun elevation at the camera's local horizon, degrees. */
  elevationDeg: number
  /** Elevation used for the sky-atmosphere light only (identical by day). */
  virtualElevationDeg: number
  /** Multiplier on Cesium's atmosphereLightIntensity. */
  lightIntensityScale: number
  /** Cesium SkyAtmosphere HSB shifts. */
  hueShift: number
  saturationShift: number
  brightnessShift: number
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function smoothStep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

/**
 * Atmosphere parameters for a real sun elevation (degrees above the horizon).
 * The twilight model is applied near the surface only: above ~150 km the
 * camera can see both day and night sides, so Cesium's own dynamic atmosphere
 * lighting is kept and the twilight override fades out by ~400 km.
 */
export function twilightAtmosphere(elevationDeg: number, altitudeKm: number = 0): TwilightAtmosphereState {
  const e = Number.isFinite(elevationDeg) ? elevationDeg : 0
  const blend = 1 - smoothStep(150, 400, Math.max(0, altitudeKm))
  // Keep a low-sun scattering geometry while the sun is below the horizon:
  // the virtual elevation decays slowly instead of following the real sun
  // into darkness.  Above the horizon the real elevation is used directly.
  const virtual = e >= -1.5 ? e : -1.5 + (e + 1.5) * 0.08
  // Sky brightness decays exponentially with solar depression and fades to
  // black at the astronomical-twilight boundary (-18°).
  const intensity = e >= 0 ? 1 : clamp01(Math.exp(e / 7) * smoothStep(-18, -14, e))
  return {
    elevationDeg: e,
    virtualElevationDeg: e + (virtual - e) * blend,
    lightIntensityScale: 1 + (intensity - 1) * blend,
    hueShift: 0,
    saturationShift: 0,
    brightnessShift: 0,
  }
}

/**
 * Rotate a unit sun direction (ECEF) around the local vertical to a target
 * elevation while preserving its azimuth.  Returns null near the zenith where
 * azimuth is undefined.
 */
export function sunDirectionAtElevation(
  sun: readonly [number, number, number],
  latDeg: number,
  lonDeg: number,
  elevationDeg: number,
): [number, number, number] | null {
  const length = Math.hypot(sun[0], sun[1], sun[2])
  if (!(length > 0)) return null
  const x = sun[0] / length
  const y = sun[1] / length
  const z = sun[2] / length
  const lat = (latDeg * Math.PI) / 180
  const lon = (lonDeg * Math.PI) / 180
  const sinLat = Math.sin(lat)
  const cosLat = Math.cos(lat)
  const sinLon = Math.sin(lon)
  const cosLon = Math.cos(lon)
  const east = -x * sinLon + y * cosLon
  const north = -x * sinLat * cosLon - y * sinLat * sinLon + z * cosLat
  const horizontal = Math.hypot(east, north)
  if (horizontal < 1e-9) return null
  const targetUp = Math.sin((elevationDeg * Math.PI) / 180)
  const scale = Math.sqrt(Math.max(0, 1 - targetUp * targetUp)) / horizontal
  const e2 = east * scale
  const n2 = north * scale
  const u2 = targetUp
  // Local ENU -> ECEF rotation.
  const wx = -sinLon * e2 - sinLat * cosLon * n2 + cosLat * cosLon * u2
  const wy = cosLon * e2 - sinLat * sinLon * n2 + cosLat * sinLon * u2
  const wz = cosLat * n2 + sinLat * u2
  const wlen = Math.hypot(wx, wy, wz) || 1
  return [wx / wlen, wy / wlen, wz / wlen]
}

// Visual transition bands for Cesium's near haze and orbital scattering.
// GlobeFS chooses one of them per tile, based on tile distance. Fading
// haze to zero before admitting scattering avoids two different transfer
// functions on adjacent tiles. Keep fog culling independent of the effect.
export const FOG_TOP_M = 24_000
export const SCATTER_FULL_M = 100_000

export function nearHaze(heightM: number): number {
  return 0.22 * (1 - smoothStep(FOG_TOP_M / 2, FOG_TOP_M, heightM))
}
