// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { solveEccentricAnomaly } from '../eps/stellarForcing.ts'

/** Physical boundary conditions of the fast climate model, which averages over each spin. */
export interface OrogenPlanet {
  readonly orbitalPeriodS: number
  readonly fluxAtSemimajorAxisWm2: number
  /** Effective temperature of the illuminating star, used for its shortwave spectrum. */
  readonly stellarTemperatureK: number
  readonly rotationRadPerS: number
  readonly radiusM: number
  readonly gravityMs2: number
  readonly meanSeaLevelPressureHpa: number
  readonly eccentricity: number
  /** Apparent solar longitude at periapsis, increasing from northern spring equinox. */
  readonly periapsisSolarLongitudeDeg: number
}

export const earthOrogenPlanet: OrogenPlanet = Object.freeze({
  orbitalPeriodS: 31_560_000, fluxAtSemimajorAxisWm2: 1361, stellarTemperatureK: 5772, rotationRadPerS: 7.292e-5,
  radiusM: 6_371_000, gravityMs2: 9.81, meanSeaLevelPressureHpa: 1011,
  eccentricity: 0, periapsisSolarLongitudeDeg: 0,
})

/** Spring equinox on the reference model's zero-based seasonal clock. */
export const orogenEquinoxMonth = 2.63

/** Resolve optional planetary inputs against the original reference configuration. */
export function resolveOrogenPlanet(input?: Partial<OrogenPlanet>): OrogenPlanet {
  if (!input) return earthOrogenPlanet
  const planet = { ...earthOrogenPlanet, ...input }
  if (!Object.values(planet).every(Number.isFinite) || planet.orbitalPeriodS <= 0
      || planet.fluxAtSemimajorAxisWm2 < 0 || planet.stellarTemperatureK <= 0 || planet.rotationRadPerS <= 0
      || planet.radiusM <= 0 || planet.gravityMs2 <= 0 || planet.meanSeaLevelPressureHpa <= 0
      || planet.eccentricity < 0 || planet.eccentricity >= 1
      || !Number.isFinite(planet.fluxAtSemimajorAxisWm2 / (1 - planet.eccentricity) ** 2)) {
    throw new RangeError('Expected a finite bound orbit, nonnegative flux, and positive stellar temperature, period, spin, radius, gravity and pressure')
  }
  return planet
}

/** Convert the reference distance per degree to the actual planet's scale. */
export function climateKmPerDegree(radiusM: number): number {
  return 111.2 * (radiusM / earthOrogenPlanet.radiusM)
}

/** Locate the sun and its normal irradiance at one equal-duration orbital sample. */
export function seasonSolarPosition(
  planet: OrogenPlanet, obliquityRad: number, month: number,
) {
  const phase = 2 * Math.PI * (month - orogenEquinoxMonth) / 12
  const { eccentricity: e, fluxAtSemimajorAxisWm2 } = planet
  let longitude = phase
  let irradianceWm2 = fluxAtSemimajorAxisWm2
  if (e > 0) {
    const periapsis = (planet.periapsisSolarLongitudeDeg % 360) * Math.PI / 180
    const axisRatio = Math.sqrt((1 - e) * (1 + e))
    const eccentricAtEquinox = Math.atan2(-axisRatio * Math.sin(periapsis), e + Math.cos(periapsis))
    const meanAtEquinox = eccentricAtEquinox - e * Math.sin(eccentricAtEquinox)
    const unwrapped = meanAtEquinox + phase
    const mean = unwrapped - 2 * Math.PI * Math.round(unwrapped / (2 * Math.PI))
    const eccentric = solveEccentricAnomaly(mean, e)
    const distance = 1 - e * Math.cos(eccentric)
    longitude = periapsis + Math.atan2(axisRatio * Math.sin(eccentric), Math.cos(eccentric) - e)
    irradianceWm2 /= distance ** 2
  }
  return { declination: Math.asin(Math.sin(obliquityRad) * Math.sin(longitude)), irradianceWm2 }
}

/** Average the sun's flux over a full spin, including polar day and night. */
export function dailySolarWm2(latitude: number, solar: ReturnType<typeof seasonSolarPosition>): number {
  const { declination, irradianceWm2 } = solar
  const sunset = Math.acos(Math.max(-1, Math.min(1, -Math.tan(latitude) * Math.tan(declination))))
  return irradianceWm2 / Math.PI * (sunset * Math.sin(latitude) * Math.sin(declination)
    + Math.cos(latitude) * Math.cos(declination) * Math.sin(sunset))
}
