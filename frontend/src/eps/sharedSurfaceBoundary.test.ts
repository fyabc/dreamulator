import { expect, it } from 'vitest'
import { readSharedT21SurfaceBoundary } from './sharedSurfaceBoundary'
import { createT21SpectralTables } from './spectralTransform'

/** Build deterministic T21 boundary fields in the shared input format. */
function fixture() {
  const { grid } = createT21SpectralTables(6_371_220)
  const landMask = Array<number>(grid.points).fill(0)
  const surfaceGeopotentialM2PerS2 = Array<number>(grid.points).fill(0)
  landMask[1] = landMask[grid.points - 1] = 1
  surfaceGeopotentialM2PerS2[1] = 39_456.568
  const digest = 'ef'.repeat(32)
  return { grid, input: { format: 'dreamulator-eps-t21-surface-v1', gravityMPerS2: 10.2786094855,
    latitudesDeg: grid.latitudesRad.map(value => value * 180 / Math.PI),
    longitudesDeg: grid.longitudesRad.map(value => value * 180 / Math.PI), landMask, surfaceGeopotentialM2PerS2,
    sha256: { mesh: digest, nativeMask: digest, nativeTopography: digest } } }
}

it('preserves the field values and provenance in native grid order', () => {
  const { grid, input } = fixture()
  const boundary = readSharedT21SurfaceBoundary(JSON.parse(JSON.stringify(input)), grid)
  expect(boundary.landMask).toEqual(Uint8Array.from(input.landMask))
  expect(boundary.surfaceGeopotentialM2PerS2[1]).toBe(39_456.568)
  expect(boundary.gravityMPerS2).toBe(input.gravityMPerS2)
  expect(boundary.sha256).toEqual(input.sha256)
})

it('rejects reversed latitudes, changed longitude origin, and malformed masks or provenance', () => {
  const { grid, input } = fixture()
  expect(() => readSharedT21SurfaceBoundary({ ...input, latitudesDeg: [...input.latitudesDeg].reverse() }, grid)).toThrow('north-first')
  expect(() => readSharedT21SurfaceBoundary({ ...input, longitudesDeg: input.longitudesDeg.map(value => value + 180) }, grid)).toThrow('coordinates')
  const mismatchedLandMask = input.landMask.slice()
  mismatchedLandMask[1] = 0
  expect(() => readSharedT21SurfaceBoundary({ ...input, landMask: mismatchedLandMask }, grid)).toThrow('invalid')
  expect(() => readSharedT21SurfaceBoundary({ ...input, gravityMPerS2: 0 }, grid)).toThrow('gravity')
  expect(() => readSharedT21SurfaceBoundary({ ...input, sha256: { ...input.sha256, mesh: 'no digest' } }, grid)).toThrow('provenance')
})
