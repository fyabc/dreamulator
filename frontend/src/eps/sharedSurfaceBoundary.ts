import type { createT21SpectralTables } from './spectralTransform'

type GridCoordinates = Pick<ReturnType<typeof createT21SpectralTables>['grid'], 'latitudesRad' | 'longitudesRad' | 'points'>

/** Check that a decoded boundary value is an object with named fields. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate a numeric grid field against its size and value bounds. */
function numericField(value: unknown, size: number): value is number[] {
  return Array.isArray(value) && value.length === size && value.every(entry => typeof entry === 'number' && Number.isFinite(entry))
}

/** Validate the shared boundary format and recover the paired T21 surface arrays. */
export function readSharedT21SurfaceBoundary(value: unknown, grid: GridCoordinates) {
  if (!record(value) || value.format !== 'dreamulator-eps-t21-surface-v1') throw new TypeError('Unknown T21 surface boundary format')
  const { latitudesDeg, longitudesDeg, gravityMPerS2, landMask, surfaceGeopotentialM2PerS2, sha256 } = value
  if (!numericField(latitudesDeg, grid.latitudesRad.length) || !numericField(longitudesDeg, grid.longitudesRad.length)
    || latitudesDeg.some((latitude, index) => Math.abs(latitude - grid.latitudesRad[index] * 180 / Math.PI) > 1e-7)
    || longitudesDeg.some((longitude, index) => Math.abs(longitude - grid.longitudesRad[index] * 180 / Math.PI) > 1e-7)) {
    throw new RangeError('Shared surface boundary must match the T21 coordinates in north-first order')
  }
  if (!(typeof gravityMPerS2 === 'number' && gravityMPerS2 > 0 && Number.isFinite(gravityMPerS2))
    || !numericField(landMask, grid.points) || !numericField(surfaceGeopotentialM2PerS2, grid.points)
    || landMask.some((value, point) => (value !== 0 && value !== 1) || surfaceGeopotentialM2PerS2[point] < 0
      || (value === 0 && surfaceGeopotentialM2PerS2[point] !== 0))) {
    throw new RangeError('Shared surface boundary has invalid gravity, mask or geopotential')
  }
  if (!record(sha256) || !['mesh', 'nativeMask', 'nativeTopography'].every(key =>
    typeof sha256[key] === 'string' && /^[a-f0-9]{64}$/.test(sha256[key]))) throw new TypeError('Missing T21 surface boundary provenance')
  return { gravityMPerS2, landMask: Uint8Array.from(landMask), surfaceGeopotentialM2PerS2: Float64Array.from(surfaceGeopotentialM2PerS2), sha256 }
}
