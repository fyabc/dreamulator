export interface ClimateGrid {
  width: number
  height: number
  values: Float32Array
  modelHeight?: Float32Array
  lapse?: Float32Array
}

export interface ClimateSamples {
  lon: Float64Array
  lat: Float64Array
  values: Float64Array
  correction: { heightM: Float32Array; lapse: Float32Array } | null
}

const RAD = Math.PI / 180

/** Reconstruct a scalar field from the actual cell centres. The display grid
 * is only a sampling lattice, never a nearest-cell copy of the field.
 * The radius is 1½ mean cell spacings, covering roughly seven centres.
 * Soften inverse squared distance over half a spacing to avoid spikes at
 * centres. The cubic taper vanishes with two derivatives at the rim. All
 * weights stay nonnegative, so the mean stays in the local sample range. */
export function sphericalClimateGrid(samples: ClimateSamples, width: number, height: number): ClimateGrid {
  const { values, correction } = samples
  const count = width * height
  const grid: ClimateGrid = { width, height, values: new Float32Array(count) }
  const weights = new Float32Array(count)
  const correctionWeights = correction ? new Float32Array(count) : null
  if (correction) {
    grid.modelHeight = new Float32Array(count)
    grid.lapse = new Float32Array(count)
  }
  const dx = 2 * Math.PI / width, dy = Math.PI / height
  const spacing = Math.sqrt(4 * Math.PI / values.length)
  const radius = Math.min(Math.PI, 1.5 * spacing)
  const rim = Math.cos(radius), scale = 1 / (1 - rim)
  const softening = (1 - Math.cos(spacing / 2)) * scale
  const sinX = Float64Array.from({ length: width }, (_, x) => Math.sin((x + 0.5) * dx - Math.PI))
  const cosX = Float64Array.from({ length: width }, (_, x) => Math.cos((x + 0.5) * dx - Math.PI))
  const sinY = Float64Array.from({ length: height }, (_, y) => Math.cos((y + 0.5) * dy))
  const cosY = Float64Array.from({ length: height }, (_, y) => Math.sin((y + 0.5) * dy))

  for (let i = 0; i < values.length; i++) {
    const lat = samples.lat[i], lon = samples.lon[i]
    if (!Number.isFinite(values[i]) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue
    const phi = lat * RAD, lambda = lon * RAD
    const north = Math.max(0, Math.ceil((Math.PI / 2 - phi - radius) / dy - 0.5))
    const south = Math.min(height - 1, Math.floor((Math.PI / 2 - phi + radius) / dy - 0.5))
    const sinLat = Math.sin(phi), cosLat = Math.cos(phi)
    const sinLon = Math.sin(lambda), cosLon = Math.cos(lambda)
    const modelM = correction?.heightM[i] ?? 0
    const rate = correction?.lapse[i] ?? NaN
    // At a pole the cap touches every longitude. Else its extreme longitude
    // is the tangent from the pole to the cap. Visit each column at most once.
    const span = Math.abs(phi) + radius >= Math.PI / 2 ? Math.PI : Math.asin(Math.min(1, Math.sin(radius) / cosLat))
    const centre = (lambda + Math.PI) / dx - 0.5
    const first = Math.ceil(centre - span / dx)
    const last = Math.min(first + width - 1, Math.floor(centre + span / dx))
    for (let y = north; y <= south; y++) {
      const a = sinLat * sinY[y] - rim, b = cosLat * cosY[y]
      let x = ((first % width) + width) % width
      for (let j = first; j <= last; j++, x = x + 1 === width ? 0 : x + 1) {
        const q = (a + b * (cosLon * cosX[x] + sinLon * sinX[x])) * scale
        if (q <= 0) continue
        const k = y * width + x
        const weight = q * q * q / (softening + 1 - q)
        weights[k] += weight
        grid.values[k] += values[i] * weight
        if (correctionWeights && grid.lapse && grid.modelHeight && Number.isFinite(rate)) {
          correctionWeights[k] += weight
          grid.modelHeight[k] += modelM * weight
          grid.lapse[k] += rate * weight
        }
      }
    }
  }
  for (let k = 0; k < count; k++) {
    grid.values[k] = weights[k] ? grid.values[k] / weights[k] : NaN
    if (correctionWeights && grid.lapse && grid.modelHeight) {
      grid.modelHeight[k] = correctionWeights[k] ? grid.modelHeight[k] / correctionWeights[k] : NaN
      grid.lapse[k] = correctionWeights[k] ? grid.lapse[k] / correctionWeights[k] : NaN
    }
  }
  return grid
}
