import type { StellarOrbit } from '../eps/stellarForcing.ts'
import { solveRotationHeatMode, type RotationLinearHeat } from './rotationPeriodicHeat.ts'

interface InsolationSample {
  incomingShortwaveWPerM2: Float64Array
}

export interface InsolationMode {
  frequencyRadPerS: number
  realWm2: Float64Array
  imagWm2: Float64Array
}

/** Fourier coefficients in orbital phase and rotation relative to mean orbital motion. */
export function resolveInsolationModes(orbit: StellarOrbit, points: number,
  sample: (orbitalS: number, spinS: number) => InsolationSample) {
  const turn = 2 * Math.PI
  const orbitRate = turn / orbit.orbitalPeriodS
  // Reindex the same two physical clocks so a long apparent day is a low frequency.
  const direction = orbit.obliquityRad > Math.PI / 2 ? -1 : 1
  const solarRate = orbit.rotationRadPerS - direction * orbitRate
  // More samples near periapsis for eccentric orbits. Bound cost at high eccentricity.
  const orbitSamples = Math.min(256, Math.max(24, Math.ceil(12 / (1 - orbit.eccentricity) ** 1.5)))
  const spinSamples = 16
  const rows = Array.from({ length: orbitSamples }, (_, orbitalIndex) => {
    const yearFraction = (orbitalIndex + .5) / orbitSamples
    return Array.from({ length: spinSamples }, (_, spinIndex) => {
      const rotationTurns = direction * yearFraction + (spinIndex + .5) / spinSamples
      return sample(yearFraction * orbit.orbitalPeriodS, turn * rotationTurns / orbit.rotationRadPerS).incomingShortwaveWPerM2
    })
  })
  const modes: InsolationMode[] = []
  for (let spin = 0; spin <= 4; spin++) {
    for (let annual = spin === 0 ? 0 : -4; annual <= 4; annual++) {
      const frequency = annual * orbitRate + spin * solarRate
      const realWm2 = new Float64Array(points)
      const imagWm2 = new Float64Array(points)
      const factor = (annual === 0 && spin === 0 ? 1 : 2) / (orbitSamples * spinSamples)
      for (let u = 0; u < orbitSamples; u++) {
        for (let v = 0; v < spinSamples; v++) {
          const angle = turn * (annual * (u + .5) / orbitSamples + spin * (v + .5) / spinSamples)
          const cosine = Math.cos(angle) * factor
          const sine = -Math.sin(angle) * factor
          const light = rows[u][v]
          for (let i = 0; i < points; i++) {
            realWm2[i] += light[i] * cosine
            imagWm2[i] += light[i] * sine
          }
        }
      }
      modes.push({
        frequencyRadPerS: Math.abs(frequency) <= 32 * Number.EPSILON * Math.max(orbitRate, orbit.rotationRadPerS)
          ? 0 : frequency,
        realWm2,
        imagWm2,
      })
    }
  }
  return modes
}

/** The mean of a complex harmonic on a time window, including its stationary limit. */
export function harmonicWindow(frequencyRadPerS: number, centreS: number, durationS: number) {
  const halfAngle = frequencyRadPerS * durationS / 2
  const average = halfAngle === 0 ? 1 : Math.sin(halfAngle) / halfAngle
  const angle = frequencyRadPerS * centreS
  return { real: average * Math.cos(angle), imaginary: -average * Math.sin(angle) }
}

/** Read any time window from the same thermal equations, including nonrepeating or slow phases. */
export function solveHarmonicThermalResponse(modes: readonly InsolationMode[], heat: RotationLinearHeat,
  surfaceFraction: Float64Array, airFraction: Float64Array) {
  const points = heat.area.length
  const responses = modes.map(({ frequencyRadPerS, realWm2, imagWm2 }) => {
    const surfaceReal = realWm2.map((q, i) => q * surfaceFraction[i])
    const surfaceImaginary = imagWm2.map((q, i) => q * surfaceFraction[i])
    const airReal = realWm2.map((q, i) => q * airFraction[i])
    const airImaginary = imagWm2.map((q, i) => q * airFraction[i])
    solveRotationHeatMode(heat, frequencyRadPerS, surfaceReal, surfaceImaginary, airReal, airImaginary)
    return { frequencyRadPerS, surfaceReal, surfaceImaginary, airReal, airImaginary }
  })
  return (centreS: number, durationS: number) => {
    const surfaceK = new Float64Array(points)
    const airK = new Float64Array(points)
    for (const response of responses) {
      const { real, imaginary } = harmonicWindow(response.frequencyRadPerS, centreS, durationS)
      for (let i = 0; i < points; i++) {
        surfaceK[i] += real * response.surfaceReal[i] + imaginary * response.surfaceImaginary[i]
        airK[i] += real * response.airReal[i] + imaginary * response.airImaginary[i]
      }
    }
    return { surfaceK, airK }
  }
}
