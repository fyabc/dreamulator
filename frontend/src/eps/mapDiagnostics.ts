import { SIGMA_CENTERS, SIGMA_LAYER_COUNT } from './sigmaColumn'

/** Layout shared by snapshots, monthly sums and saved diagnostic means. Append new planes. */
const epsMapDiagnosticGroups = {
  atmosphere: ['surfacePressure', 'cloudCover', 'waterVapor', 'relativeHumidity', 'layerTemperature', 'layerWind', 'jet', 'layerHumidity', 'layerCloud'],
  water: ['convectivePrecipitation', 'largeScalePrecipitation', 'evaporation', 'runoff', 'soilWater'],
  ice: ['seaIce', 'seaIceThickness', 'snowWater', 'snowfall', 'snowmelt'],
  energy: ['solarZenithCosine', 'albedo', 'outgoingLongwave', 'toaNet', 'toaSolar', 'toaThermal',
    'surfaceNet', 'surfaceSolar', 'surfaceThermal', 'sensibleHeat', 'latentHeat'],
} as const

export type EpsMapDiagnostic = (typeof epsMapDiagnosticGroups)[keyof typeof epsMapDiagnosticGroups][number]
export type EpsStoredMapDiagnostic = Exclude<EpsMapDiagnostic, 'jet'>

export const epsLayerDiagnostics = ['layerTemperature', 'layerWind', 'layerHumidity', 'layerCloud'] as const
export function epsDiagnosticLevels(field: EpsMapDiagnostic) {
  return epsLayerDiagnostics.some(candidate => candidate === field) ? SIGMA_LAYER_COUNT : 1
}

const fields = Object.values(epsMapDiagnosticGroups).flat()
export function isEpsMapDiagnostic(field: string | null): field is EpsMapDiagnostic {
  return fields.some(candidate => candidate === field)
}

export const epsMapDiagnosticPlanes = fields.filter(field => field !== 'jet').flatMap(field =>
  Array.from({ length: epsDiagnosticLevels(field) }, (_, index) => ({ field, level: index + 1 })))

/** Locate the requested field and sigma level in a packed model-grid snapshot. */
export function epsMapDiagnosticValues(packed: Float32Array | undefined, field: EpsMapDiagnostic, level: number) {
  if (!packed) return undefined
  // Match WebEPS's jet view by reusing the wind-speed plane nearest sigma 0.25.
  if (field === 'jet') {
    field = 'layerWind'
    level = SIGMA_CENTERS.reduce((best, sigma, index) =>
      Math.abs(sigma - 0.25) < Math.abs(SIGMA_CENTERS[best - 1] - 0.25) ? index + 1 : best, 1)
  }
  const plane = epsMapDiagnosticPlanes.findIndex(entry => entry.field === field && entry.level === Math.min(level, epsDiagnosticLevels(field)))
  const points = packed.length / epsMapDiagnosticPlanes.length
  return plane < 0 ? undefined : packed.subarray(plane * points, (plane + 1) * points)
}

/** Old frames have no diagnostics. Every new plane must cover the same model grid. */
export function validEpsMapDiagnostics(values: Float32Array | undefined, points: number) {
  return values === undefined || (values instanceof Float32Array &&
    values.length === epsMapDiagnosticPlanes.length * points && values.every(Number.isFinite))
}
