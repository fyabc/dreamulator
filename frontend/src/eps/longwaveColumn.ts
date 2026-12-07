import { cloudLongwaveTransmission, type CloudLongwaveColumn } from './cloudLongwave'

const stefanBoltzmannWPerM2K4 = 5.670374419e-8

interface LongwaveBoundary {
  readonly pathTransmission: Float64Array
  readonly cloud?: CloudLongwaveColumn
  readonly surfaceTemperatureK: number
  readonly surfaceEmissivity: number
}

export interface LongwaveColumn extends LongwaveBoundary {
  readonly interfaceTemperatureK: Float64Array
  readonly layerTemperatureK?: Float64Array
}

/** Convert temperature in kelvin to upward blackbody flux in watts per square metre. */
function blackbodyFlux(temperatureK: number) {
  const flux = stefanBoltzmannWPerM2K4 * temperatureK ** 4
  if (temperatureK < 0 || !Number.isFinite(flux)) throw new RangeError('Invalid temperature for longwave emission')
  return flux
}

/** Locate the effective emission within a layer, using a series for small optical depth. */
function emissionDepthFraction(transmission: number) {
  if (transmission === 0) return 0
  const opticalDepth = -Math.log(transmission)
  if (opticalDepth < 0.001) return 0.5 - opticalDepth / 12 + opticalDepth ** 3 / 720
  return 1 / opticalDepth - transmission / (1 - transmission)
}

/** Pick the lower radiating interface temperature while handling an inverted local lapse. */
export function lowestRadiatingInterfaceTemperatureK(upperAirK: number, centerAirK: number, surfaceK: number) {
  const reversesLapse = (centerAirK > Math.max(upperAirK, surfaceK)) || (centerAirK < Math.min(upperAirK, surfaceK))
  return reversesLapse ? surfaceK : centerAirK
}

/** Compute longwave fluxes from the supplied interface and layer temperatures. */
export function solveLongwaveColumn(column: LongwaveColumn) {
  const { interfaceTemperatureK, layerTemperatureK } = column
  const ground = interfaceTemperatureK.length - 1
  if (layerTemperatureK && layerTemperatureK.length !== ground) throw new RangeError('Invalid longwave layer temperatures')
  const faces = interfaceTemperatureK.map(blackbodyFlux)
  const centers = layerTemperatureK?.map(blackbodyFlux)
  return integrateColumn(column, ground, (layer, transmission) => {
    const upper = faces[layer]
    const lower = faces[layer + 1]
    const center = centers?.[layer]
    const localPath = transmission(layer, layer + 1)
    if (center === undefined) return linearSources(upper, lower, localPath)
    const half = Math.sqrt(localPath)
    const depth = emissionDepthFraction(half)
    const near = 1 - depth
    return [
      (near * upper + depth * center + half * (near * center + depth * lower)) / (1 + half),
      (near * lower + depth * center + half * (near * center + depth * upper)) / (1 + half),
    ]
  })
}

/** Interpolate the upward and downward source strengths through one emitting layer. */
function linearSources(upper: number, lower: number, path: number): readonly [number, number] {
  const depth = emissionDepthFraction(path)
  return [upper + depth * (lower - upper), lower + depth * (upper - lower)]
}

/** Build the EPS layer emission sources and integrate their longwave transfer. */
export function solveEpsLongwaveColumn(column: LongwaveBoundary & { readonly layerTemperatureK: Float64Array }) {
  const centers = column.layerTemperatureK.map(blackbodyFlux)
  const ground = centers.length
  const faces = new Float64Array(ground + 1)
  for (let level = 1; level < ground; level++) faces[level] = (centers[level - 1] + centers[level]) / 2
  if (ground === 1) {
    faces.fill(centers[0])
  } else if (ground > 1) {
    faces[0] = Math.max(0, 2 * centers[0] - faces[1])
    faces[ground] = Math.max(0, 2 * centers[ground - 1] - faces[ground - 1])
  }
  return integrateColumn(column, ground, (layer, transmission) => {
    const upper = faces[layer]
    const lower = faces[layer + 1]
    const center = centers[layer]
    if ((center - upper) * (lower - center) < 0) {
      const symmetric = 0.25 * (upper + lower) + 0.5 * center
      return [symmetric, symmetric]
    }
    const prefix = transmission(0, layer)
    const sourcePath = prefix > 0 ? transmission(0, layer + 1) / prefix : transmission(layer, layer + 1)
    return linearSources(upper, lower, sourcePath)
  })
}

/** Combine clear and cloudy transmission, layer emission and the emitting surface boundary. */
function integrateColumn(column: LongwaveBoundary, ground: number,
  sources: (layer: number, transmission: (upper: number, lower: number) => number) => readonly [number, number]) {
  const { pathTransmission, surfaceTemperatureK, surfaceEmissivity, cloud } = column
  const interfaces = ground + 1
  if (interfaces < 2 || pathTransmission.length !== interfaces ** 2) throw new RangeError('Invalid longwave column dimensions')
  if (!(surfaceEmissivity >= 0 && surfaceEmissivity <= 1)) throw new RangeError('Invalid longwave surface emissivity')
  /** Read the clear-sky transmission between two column interfaces. */
  const clearPath = (upper: number, lower: number) => pathTransmission[upper * interfaces + lower]
  for (let upper = 0; upper < interfaces; upper++) {
    if (clearPath(upper, upper) !== 1) throw new RangeError('A zero-length path must transmit all longwave radiation')
    for (let lower = upper + 1; lower < interfaces; lower++) {
      const path = clearPath(upper, lower)
      if (!(path >= 0 && path <= Math.min(clearPath(upper, lower - 1), clearPath(upper + 1, lower)))) {
        throw new RangeError('Longwave transmission must decrease or remain constant along a longer path')
      }
    }
  }

  const paths = cloud ? cloudLongwaveTransmission(pathTransmission, cloud) : pathTransmission
  /** Read the total longwave transmission along an interface-to-interface path. */
  const transmission = (upper: number, lower: number) => paths[upper * interfaces + lower]
  const upwardSource = new Float64Array(ground)
  const downwardSource = new Float64Array(ground)
  for (let layer = 0; layer < ground; layer++) {
    const [upward, downward] = sources(layer, transmission)
    upwardSource[layer] = upward
    downwardSource[layer] = downward
  }
  const upwardWPerM2 = new Float64Array(interfaces)
  const downwardWPerM2 = new Float64Array(interfaces)
  for (let level = 1; level < interfaces; level++) {
    for (let layer = 0; layer < level; layer++) {
      downwardWPerM2[level] += downwardSource[layer] * (transmission(layer + 1, level) - transmission(layer, level))
    }
  }
  const surfaceUpward = surfaceEmissivity * blackbodyFlux(surfaceTemperatureK) + (1 - surfaceEmissivity) * downwardWPerM2[ground]
  for (let level = 0; level < interfaces; level++) {
    upwardWPerM2[level] = surfaceUpward * transmission(level, ground)
    for (let layer = level; layer < ground; layer++) {
      upwardWPerM2[level] += upwardSource[layer] * (transmission(level, layer) - transmission(level, layer + 1))
    }
  }
  const netDownwardWPerM2 = downwardWPerM2.map((downward, level) => downward - upwardWPerM2[level])
  const layerHeatingWPerM2 = netDownwardWPerM2.slice(0, ground).map((downward, layer) => downward - netDownwardWPerM2[layer + 1])
  return {
    upwardWPerM2, downwardWPerM2, netDownwardWPerM2, layerHeatingWPerM2,
    surfaceHeatingWPerM2: netDownwardWPerM2[ground], outgoingAtTopWPerM2: upwardWPerM2[0],
  }
}
