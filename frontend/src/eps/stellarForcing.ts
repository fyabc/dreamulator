import type { createT21SpectralTransform } from './spectralTransform.ts'

export interface StellarOrbit {
  readonly fluxAtSemimajorAxisWPerM2: number
  readonly orbitalPeriodS: number
  readonly rotationRadPerS: number
  readonly eccentricity: number
  readonly obliquityRad: number
  readonly periapsisSolarLongitudeRad: number
  readonly epochMeanAnomalyRad: number
  readonly epochPrimeMeridianRightAscensionRad: number
}

export type StellarSampleClock = (elapsedS: number, stepS: number) => {
  readonly orbitalElapsedS: number
  readonly rotationElapsedS: number
}

type T21Grid = ReturnType<typeof createT21SpectralTransform>['grid']
type StellarGrid = Pick<T21Grid, 'points' | 'latitudeSines' | 'longitudesRad'>
const fullTurn = 2 * Math.PI

/** Solve Kepler's equation for the eccentric anomaly at a given mean anomaly. */
export function solveEccentricAnomaly(meanAnomalyRad: number, eccentricity: number) {
  if (eccentricity === 0 || meanAnomalyRad === 0) return meanAnomalyRad
  const target = Math.abs(meanAnomalyRad)
  let lower = target
  let upper = Math.min(Math.PI, target + eccentricity)
  for (let iteration = 0; iteration < 64; iteration++) {
    const midpoint = (lower + upper) / 2
    if (midpoint === lower || midpoint === upper) break
    if (midpoint - eccentricity * Math.sin(midpoint) < target) lower = midpoint
    else upper = midpoint
  }
  return Math.sign(meanAnomalyRad) * (lower + upper) / 2
}

/** Build the orbit and rotation sampler for incident shortwave on a latitude–longitude grid. */
export function createT21StellarForcing(grid: StellarGrid, orbit: StellarOrbit) {
  const { fluxAtSemimajorAxisWPerM2, orbitalPeriodS, rotationRadPerS, eccentricity, obliquityRad,
    periapsisSolarLongitudeRad, epochMeanAnomalyRad, epochPrimeMeridianRightAscensionRad } = orbit
  if (![fluxAtSemimajorAxisWPerM2, orbitalPeriodS, rotationRadPerS, eccentricity, obliquityRad,
    periapsisSolarLongitudeRad, epochMeanAnomalyRad, epochPrimeMeridianRightAscensionRad].every(Number.isFinite)
    || fluxAtSemimajorAxisWPerM2 < 0 || orbitalPeriodS <= 0 || rotationRadPerS < 0
    || eccentricity < 0 || eccentricity >= 1 || obliquityRad < 0 || obliquityRad > Math.PI
    || !Number.isFinite(fluxAtSemimajorAxisWPerM2 / (1 - eccentricity) ** 2)) {
    throw new RangeError('Expected a finite bound stellar orbit, obliquity between zero and pi, and nonnegative flux and rotation')
  }
  const spinPeriodS = rotationRadPerS === 0 ? Infinity : fullTurn / rotationRadPerS
  const latitudeCosines = grid.latitudeSines.map(sine => Math.sqrt(1 - sine * sine))
  const longitudeCosines = grid.longitudesRad.map(Math.cos)
  const longitudeSines = grid.longitudesRad.map(Math.sin)
  const longitudeCount = grid.longitudesRad.length
  const cosTilt = Math.cos(obliquityRad)
  const sinTilt = Math.sin(obliquityRad)
  const periapsisPhase = periapsisSolarLongitudeRad % fullTurn
  const meanAnomalyPhase = epochMeanAnomalyRad % fullTurn
  const meridianPhase = epochPrimeMeridianRightAscensionRad % fullTurn
  const eccentricityFactor = Math.sqrt((1 - eccentricity) * (1 + eccentricity))

  return (orbitalElapsedS: number, rotationElapsedS = orbitalElapsedS) => {
    if (!Number.isFinite(orbitalElapsedS) || !Number.isFinite(rotationElapsedS)) throw new RangeError('Expected finite model time in seconds')
    let meanAnomaly = (meanAnomalyPhase + fullTurn * ((orbitalElapsedS % orbitalPeriodS) / orbitalPeriodS)) % fullTurn
    if (meanAnomaly > Math.PI) meanAnomaly -= fullTurn
    if (meanAnomaly < -Math.PI) meanAnomaly += fullTurn
    const anomaly = solveEccentricAnomaly(meanAnomaly, eccentricity)
    const distanceOverSemimajorAxis = 1 - eccentricity * Math.cos(anomaly)
    const trueAnomaly = Math.atan2(eccentricityFactor * Math.sin(anomaly), Math.cos(anomaly) - eccentricity)
    const solarLongitude = periapsisPhase + trueAnomaly
    const meridian = meridianPhase + fullTurn * ((rotationElapsedS % spinPeriodS) / spinPeriodS)
    const incomingNormalIrradianceWPerM2 = fluxAtSemimajorAxisWPerM2 / distanceOverSemimajorAxis ** 2
    const equatorialX = Math.cos(solarLongitude)
    const equatorialY = cosTilt * Math.sin(solarLongitude)
    const north = sinTilt * Math.sin(solarLongitude)
    const meridianCosine = Math.cos(meridian)
    const meridianSine = Math.sin(meridian)
    const bodyX = equatorialX * meridianCosine + equatorialY * meridianSine
    const bodyY = equatorialY * meridianCosine - equatorialX * meridianSine
    const zenithCosine = new Float64Array(grid.points)
    for (const [latitude, sine] of grid.latitudeSines.entries()) {
      for (let longitude = 0; longitude < longitudeCount; longitude++) {
        const projection = sine * north + latitudeCosines[latitude]
          * (bodyX * longitudeCosines[longitude] + bodyY * longitudeSines[longitude])
        zenithCosine[latitude * longitudeCount + longitude] = Math.max(-1, Math.min(1, projection))
      }
    }
    const incomingShortwaveWPerM2 = zenithCosine.map(cosine => incomingNormalIrradianceWPerM2 * Math.max(0, cosine))
    return { distanceOverSemimajorAxis, incomingNormalIrradianceWPerM2, zenithCosine, incomingShortwaveWPerM2 }
  }
}
