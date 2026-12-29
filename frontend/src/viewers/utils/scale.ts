/**
 * Scale functions and orbital math for 3D stellar system visualization.
 *
 * All distances and sizes use real astronomical proportions in AU.
 * Visibility of small bodies at system scale is handled by the Label
 * component (leader lines + dots) and minimum apparent-size glow,
 * NOT by distorting proportions.
 *
 * Reference scales (real):
 *   Sun radius:    0.00465 AU   (696,340 km)
 *   Earth radius:  0.0000426 AU (6,371 km)
 *   Earth orbit:   1.0 AU
 *   Jupiter orbit: 5.2 AU
 *
 * At 1 AU viewing distance, the Sun subtends ~0.5° — barely a pixel.
 * This is correct; Space Engine and Universe Sandbox behave the same way.
 * Labels and leader lines make small bodies findable.
 */

// ---------------------------------------------------------------------------
// Unit conversions → AU (the single scene unit)
// ---------------------------------------------------------------------------

export const KM_PER_AU = 149_597_870.7
const SOLAR_RADIUS_KM = 696_340
export const EARTH_RADIUS_KM = 6_371

/** Convert solar radii (R☉) to AU. */
export function solarRadiiToAU(rSun: number): number {
  return (rSun * SOLAR_RADIUS_KM) / KM_PER_AU
}

/** Convert Earth radii (R⊕) to AU. */
export function earthRadiiToAU(rEarth: number): number {
  return (rEarth * EARTH_RADIUS_KM) / KM_PER_AU
}

// ---------------------------------------------------------------------------
// Minimum apparent size — ensures bodies are never truly invisible
// ---------------------------------------------------------------------------

/**
 * Minimum visual radius in AU so that bodies always have a clickable
 * region even when their real radius is sub-pixel at the current zoom.
 *
 * 0.008 AU ≈ 1.7× the Sun's real radius — large enough to click on,
 * small enough to not obscure inner planet orbits.
 */
// ---------------------------------------------------------------------------
// Display formatting — human-friendly radius/mass values
// ---------------------------------------------------------------------------

const KM_PER_EARTH_RADIUS_DISPLAY = 6371

/**
 * Format a radius in Earth radii for display.
 * Large bodies (≥ 0.01 R⊕ ≈ 64 km) shown in R⊕; small bodies in km.
 */
export function formatRadius(rEarth: number): string {
  if (rEarth >= 0.01) {
    return `${parseFloat(rEarth.toPrecision(3))} R⊕`
  }
  const km = rEarth * KM_PER_EARTH_RADIUS_DISPLAY
  return `${parseFloat(km.toPrecision(3))} km`
}

/**
 * Format a mass in Earth masses for display.
 * Large bodies (≥ 0.001 M⊕) shown in M⊕; small bodies in kg.
 */
export function formatMass(mEarth: number): string {
  if (mEarth >= 0.001) {
    return `${parseFloat(mEarth.toPrecision(3))} M⊕`
  }
  // Convert to kg: 1 M⊕ = 5.9722e24 kg
  const kg = mEarth * 5.9722e24
  return `${kg.toExponential(2)} kg`
}

export const MIN_VISUAL_RADIUS_AU = 0.008

/**
 * Get an effective visual radius that is at least MIN_VISUAL_RADIUS_AU.
 * The real geometry is at `realRadiusAU`; the returned value is what
 * glow shells and click targets should use.
 */
export function effectiveVisualRadius(realRadiusAU: number): number {
  return Math.max(realRadiusAU, MIN_VISUAL_RADIUS_AU)
}

// ---------------------------------------------------------------------------
// Orbital position computation (real AU, no scaling)
// ---------------------------------------------------------------------------

export interface OrbitalElements {
  semi_major_axis_au: number
  eccentricity: number
  inclination_deg?: number
  longitude_ascending_node_deg?: number
  argument_of_periapsis_deg?: number
  mean_anomaly_epoch_deg?: number
}

/**
 * Solve Kepler's equation M = E - e·sin(E) via Newton-Raphson.
 *
 * @param M - Mean anomaly in radians
 * @param e - Eccentricity (0 ≤ e < 1)
 * @returns Eccentric anomaly E in radians
 */
function solveKepler(M: number, e: number): number {
  M %= 2 * Math.PI
  let E = e < 0.8 ? M : Math.sign(M) * Math.PI
  for (let i = 0; i < 20; i++) {
    const dE = (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E))
    E -= dE
    if (Math.abs(dE) < 1e-10) break
  }
  return E
}

/** Mean anomaly elapsed since the catalog epoch, degrees; 0 when period/time is unknown. */
export function orbitalAnomalyDeg(periodDays: number | null | undefined, atDays: number): number {
  if (!Number.isFinite(atDays) || periodDays === null || periodDays === undefined) return 0
  if (!Number.isFinite(periodDays) || periodDays <= 0) return 0
  return (atDays / periodDays) * 360
}

/**
 * Compute the 3D position of an orbiting body in AU.
 *
 * Coordinate system: XZ is the reference plane, Y is "up".
 *
 * @param elements - Keplerian orbital elements
 * @param timeAnomalyDeg - Additional mean anomaly offset in degrees (0 = epoch)
 * @returns [x, y, z] in AU
 */
export function computeOrbitalPosition(
  elements: OrbitalElements,
  timeAnomalyDeg: number = 0,
): [number, number, number] {
  const a = elements.semi_major_axis_au
  const e = elements.eccentricity
  // Early heightmap catalogs omit the inclination of the reference plane.
  const i = ((elements.inclination_deg ?? 0) * Math.PI) / 180
  const omega = ((elements.argument_of_periapsis_deg ?? 0) * Math.PI) / 180
  const Omega = ((elements.longitude_ascending_node_deg ?? 0) * Math.PI) / 180
  const M0 = ((elements.mean_anomaly_epoch_deg ?? 0) * Math.PI) / 180
  const M = M0 + (timeAnomalyDeg * Math.PI) / 180

  const E = solveKepler(M, e)

  const cosV = (Math.cos(E) - e) / (1 - e * Math.cos(E))
  const sinV = (Math.sqrt(1 - e * e) * Math.sin(E)) / (1 - e * Math.cos(E))
  const v = Math.atan2(sinV, cosV)

  const r = a * (1 - e * Math.cos(E))

  // Position in orbital plane
  const xOrb = r * Math.cos(v + omega)
  const yOrb = r * Math.sin(v + omega)

  // Rotate by ascending node longitude and inclination
  const x = xOrb * Math.cos(Omega) - yOrb * Math.sin(Omega) * Math.cos(i)
  const z = xOrb * Math.sin(Omega) + yOrb * Math.cos(Omega) * Math.cos(i)
  const y = yOrb * Math.sin(i)

  return [x, y, z]
}

/**
 * Generate points along an orbital ellipse for rendering orbit lines.
 *
 * @param elements - Keplerian orbital elements
 * @param segments - Number of line segments (default 128)
 * @returns Array of [x, y, z] points in AU
 */
export function computeOrbitPath(
  elements: OrbitalElements,
  segments: number = 128,
): [number, number, number][] {
  const points: [number, number, number][] = []
  for (let j = 0; j <= segments; j++) {
    // Sample uniformly in eccentric anomaly so even narrow ellipses resolve periapsis.
    const E = (j / segments) * 2 * Math.PI
    const anomaly = ((E - elements.eccentricity * Math.sin(E)) * 180 / Math.PI) - (elements.mean_anomaly_epoch_deg ?? 0)
    points.push(computeOrbitalPosition(elements, anomaly))
  }
  return points
}
