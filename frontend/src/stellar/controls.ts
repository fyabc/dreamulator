import { magnitudeStep, type ParameterScale } from '../components/world/parameterScale'
import type { StellarValues } from './model'

// These are interaction ranges, not new constraints on stellar evolution.
export const stellarControls: Record<keyof StellarValues, ParameterScale> = {
  mass: { range: [0.08, 2], log: true, step: 0.001, min: 0.08, max: 120 },
  luminosity: { range: [0.0005, 10], log: true, step: magnitudeStep, min: 0.000001 },
  age_gyr: { range: [0.01, 14], step: 0.01, min: 0.01 },
  metallicity: { range: [-2.5, 0.5], step: 0.01 },
  temperature: { range: [2600, 7200], step: 10, min: 10 },
}
