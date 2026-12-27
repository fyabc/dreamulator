import { equatorialDir } from './frameFit'
import { frameDirFrom, greatCirclePaths } from './graticule'
import { altAzFromDir, type Vec3 } from './panProjector'
import type { SkyProjector } from './projector'

/** A circle of constant declination is independent of local sidereal time.
 * Set hour angle zero on the meridian and use the chart's own ENU projection.
 * Individual objects still require the ephemeris. */
export function declinationGuide(latitude: number, projector: SkyProjector) {
  const radians = latitude * Math.PI / 180
  const s = Math.sin(radians)
  const c = Math.cos(radians)
  const direction = frameDirFrom([
    { e: 0, n: 1, u: 0 },
    { e: -s, n: 0, u: c },
    { e: c, n: 0, u: s },
  ], equatorialDir)
  const project = (vector: Vec3) => {
    const { altDeg, azDeg } = altAzFromDir(vector)
    // At a pole the equator lies on the horizon. Round off values
    // very close to zero so floating point cos(π/2) cannot cut the circle in half.
    return projector.project(Math.abs(altDeg) < 1e-10 ? 0 : altDeg, azDeg)
  }
  return Array.from({ length: 11 }, (_, index) => {
    const declination = (index - 5) * 15
    return { declination, path: greatCirclePaths(project, direction, declination).join(' ') }
  })
}
