import { cloudLongwaveLayerTransmission, type CloudLongwaveColumn } from './cloudLongwave'

const transmissionFloor = 1e-6
/** Bound the path transmission away from the singular endpoints used in the layer formulas. */
const boundTransmission = (value: number) => Math.max(transmissionFloor, Math.min(1 - transmissionFloor, value))
/** Evaluate the stock water-vapor absorption line fit at short paths. */
const waterLine = (water: number) => 0.846 * ((water + 3.59e-5) ** 0.243 - (3.59e-5) ** 0.243)
/** Evaluate the baseline-subtracted CO₂ absorption line fit. */
const carbonLine = (carbon: number) => 0.0676 * ((carbon + 0.01022) ** 0.421 - 0.01022 ** 0.421)
/** Evaluate the baseline-subtracted ozone absorption line fit. */
const ozoneLine = (ozone: number) => 0.209 * ((ozone + 7e-5) ** 0.436 - (7e-5) ** 0.436)
/** Evaluate water-vapor transmission through the overlapping CO₂ spectral window. */
const carbonWindow = (water: number) => 1 - 0.832 * ((water + 0.0286) ** 0.26 - 0.0286 ** 0.26)
const waterAtJoin = waterLine(0.01)
const carbonAtJoin = carbonLine(1)
const ozoneAtJoin = ozoneLine(0.01)
const windowAtJoin = carbonWindow(2)

export interface StockLongwaveColumn {
  readonly interfacePressurePa: Float64Array
  readonly layerTemperatureK: Float64Array
  readonly waterVaporMassFraction: Float64Array
  readonly ozoneMassFraction: Float64Array
  readonly carbonDioxideMoleFraction: number
  readonly gravityMPerS2: number
  readonly waterContinuumPerGPerCm2: number
  readonly surfaceTemperatureK: number
  readonly surfaceEmissivity: number
  readonly cloud?: CloudLongwaveColumn
}

export type StockLongwaveFluxes = ReturnType<typeof stockLongwaveFluxes>
export type StockLongwaveBatch = (columns: readonly StockLongwaveColumn[]) => Promise<readonly StockLongwaveFluxes[]>

/** Allocate the interface and layer scratch fields for one emission profile. */
export function createStockLongwaveEmissionScratch(layers: number) {
  return { center: new Float64Array(layers), face: new Float64Array(layers + 1),
    centerPressure: new Float64Array(layers), cloudLayer: new Float64Array(layers) }
}

/** Combine the stock gas-band and continuum fits for a clear path. */
export function stockClearLongwavePath(water: number, carbon: number, ozone: number, continuum: number) {
  const waterLines = water <= 0.01 ? waterLine(water) : waterAtJoin + 0.24 * Math.log10((water + 0.01) / 0.02)
  const waterAbsorption = Math.min(1, waterLines - Math.expm1(-continuum * water))
  const carbonAbsorption = carbon <= 1 ? carbonLine(carbon) : carbonAtJoin + 0.0546 * Math.log10(carbon)
  const ozoneAbsorption = ozone <= 0.01 ? ozoneLine(ozone) : ozoneAtJoin + 0.0212 * Math.log10(ozone / 0.01)
  const overlap = water <= 2 ? carbonWindow(water) : Math.max(0, windowAtJoin - 0.1196 * Math.log((water - 0.6931) / (2 - 0.6931)))
  return boundTransmission(1 - waterAbsorption - ozoneAbsorption - carbonAbsorption * overlap)
}

/** Validate the input and prepare blackbody sources on the original double-precision interfaces. */
export function prepareStockLongwaveEmission(column: StockLongwaveColumn,
  { center, face, centerPressure, cloudLayer } = createStockLongwaveEmissionScratch(column.layerTemperatureK.length)) {
  const { interfacePressurePa: pressure, layerTemperatureK, waterVaporMassFraction, ozoneMassFraction, cloud,
    surfaceTemperatureK, surfaceEmissivity, gravityMPerS2, carbonDioxideMoleFraction, waterContinuumPerGPerCm2 } = column
  const ground = layerTemperatureK.length
  const count = ground + 1
  if (ground < 2 || pressure.length !== count || waterVaporMassFraction.length !== ground || ozoneMassFraction.length !== ground
    || center.length !== ground || face.length !== count || centerPressure.length !== ground || cloudLayer.length !== ground
    || (cloud && cloud.layerCloudFraction.length !== ground) || pressure[0] !== 0
    || !(gravityMPerS2 > 0 && Number.isFinite(gravityMPerS2)) || !(carbonDioxideMoleFraction >= 0 && carbonDioxideMoleFraction <= 1)
    || !(surfaceEmissivity >= 0 && surfaceEmissivity <= 1) || !(surfaceTemperatureK > 0 && Number.isFinite(surfaceTemperatureK))
    || !(waterContinuumPerGPerCm2 >= 0 && Number.isFinite(waterContinuumPerGPerCm2))) throw new RangeError('Invalid stock longwave column')

  /** Compute the stock blackbody flux in watts per square metre from temperature in kelvin. */
  const blackbody = (temperatureK: number) => 5.67e-8 * temperatureK ** 4
  for (let layer = 0; layer < ground; layer++) {
    const upper = pressure[layer]
    const lower = pressure[layer + 1]
    center[layer] = blackbody(layerTemperatureK[layer])
    if (!(lower > upper && Number.isFinite(lower) && layerTemperatureK[layer] > 0 && Number.isFinite(center[layer])
      && Number.isFinite(waterVaporMassFraction[layer]) && ozoneMassFraction[layer] >= 0 && Number.isFinite(ozoneMassFraction[layer]))) {
      throw new RangeError(`Invalid stock longwave layer ${layer}`)
    }
    centerPressure[layer] = (upper + lower) / 2
  }
  /** Interpolate the layer-centre blackbody flux to the interface pressure. */
  const interpolate = (target: number, above: number, below: number) => center[above] + (center[below] - center[above])
    * (pressure[target] - centerPressure[above]) / (centerPressure[below] - centerPressure[above])
  face[0] = interpolate(0, 0, 1)
  for (let level = 1; level < ground; level++) face[level] = interpolate(level, level - 1, level)
  const skin = blackbody(surfaceTemperatureK)
  const lowest = center[ground - 1]
  face[ground] = (lowest - face[ground - 1]) * (lowest - skin) > 0 ? skin : interpolate(ground, ground - 2, ground - 1)
  if (cloud) cloudLongwaveLayerTransmission(cloud, cloudLayer)
  else cloudLayer.fill(1)
  return { center, face, skin, centerPressure, cloudLayer }
}

/** Diagnose net flux and its layer convergence from the two interface fluxes. */
export function stockLongwaveFluxes(upwardWPerM2: Float64Array, downwardWPerM2: Float64Array) {
  const ground = upwardWPerM2.length - 1
  const netDownwardWPerM2 = new Float64Array(ground + 1)
  const layerHeatingWPerM2 = new Float64Array(ground)
  netDownwardWPerM2[0] = downwardWPerM2[0] - upwardWPerM2[0]
  for (let layer = 0; layer < ground; layer++) {
    const lower = layer + 1
    netDownwardWPerM2[lower] = downwardWPerM2[lower] - upwardWPerM2[lower]
    layerHeatingWPerM2[layer] = netDownwardWPerM2[layer] - netDownwardWPerM2[lower]
  }
  return { upwardWPerM2, downwardWPerM2, netDownwardWPerM2, layerHeatingWPerM2,
    surfaceHeatingWPerM2: netDownwardWPerM2[ground], outgoingAtTopWPerM2: upwardWPerM2[0] }
}

/** Integrate stock longwave transfer through gases, clouds and the emitting surface. */
export function solveStockLongwaveColumn(column: StockLongwaveColumn) {
  const { interfacePressurePa: pressure, waterVaporMassFraction, ozoneMassFraction, surfaceEmissivity,
    gravityMPerS2, carbonDioxideMoleFraction, waterContinuumPerGPerCm2 } = column
  const { center, face, skin, centerPressure, cloudLayer } = prepareStockLongwaveEmission(column)
  const ground = center.length
  const count = ground + 1
  const water = new Float64Array(count)
  const carbon = new Float64Array(count)
  const ozone = new Float64Array(count)
  const carbonPathPerMass = 100 * carbonDioxideMoleFraction * (0.0440098 / 0.0289644) / 1.9635
  for (let layer = 0; layer < ground; layer++) {
    const upper = pressure[layer]
    const lower = pressure[layer + 1]
    const weightedMass = (lower - upper) / gravityMPerS2 * centerPressure[layer] / 100_000
    water[layer + 1] = water[layer] + 0.1 * waterVaporMassFraction[layer] * weightedMass
    carbon[layer + 1] = carbon[layer] + carbonPathPerMass * weightedMass
    ozone[layer + 1] = ozone[layer] + (100 / 2.14) * ozoneMassFraction[layer] * weightedMass
  }

  /** Evaluate the clear-sky transmission over the path between two interfaces. */
  const clear = (upper: number, lower: number) => stockClearLongwavePath(water[lower] - water[upper], carbon[lower] - carbon[upper],
    ozone[lower] - ozone[upper], waterContinuumPerGPerCm2)
  const transmission = new Float64Array(count * count)
  const clearFromTop = new Float64Array(count)
  for (let upper = 0; upper < count; upper++) {
    transmission[upper * count + upper] = 1
    let cloudPath = 1
    for (let lower = upper + 1; lower < count; lower++) {
      cloudPath *= cloudLayer[lower - 1]
      const clearPath = clear(upper, lower)
      if (upper === 0) clearFromTop[lower] = clearPath
      const path = clearPath * cloudPath
      if (!Number.isFinite(path)) throw new RangeError('Invalid stock longwave transmission')
      transmission[upper * count + lower] = path
    }
  }
  /** Read the combined cloudy and clear transmission from the interface matrix. */
  const path = (upper: number, lower: number) => transmission[upper * count + lower]

  let priorClear = 1 - transmissionFloor
  const upwardSource = new Float64Array(ground)
  const downwardSource = new Float64Array(ground)
  for (let layer = 0; layer < ground; layer++) {
    const prefixClear = clearFromTop[layer + 1]
    const effective = boundTransmission(prefixClear / priorClear * cloudLayer[layer])
    priorClear = prefixClear
    const above = face[layer]
    const below = face[layer + 1]
    if ((center[layer] - above) * (center[layer] - below) > 0) {
      upwardSource[layer] = downwardSource[layer] = (2 * center[layer] + above + below) / 4
    } else {
      const depth = -Math.log(effective)
      const weight = depth < 1e-3 ? 0.5 - depth / 12 + depth ** 3 / 720 : 1 / depth - effective / (1 - effective)
      upwardSource[layer] = above + weight * (below - above)
      downwardSource[layer] = below + weight * (above - below)
    }
  }

  const downwardWPerM2 = Float64Array.from({ length: count }, (_, level) => downwardSource.subarray(0, level)
    .reduce((total, source, layer) => total + source * (path(layer + 1, level) - path(layer, level)), 0))
  const surfaceEmission = surfaceEmissivity * skin
  const reflected = (1 - surfaceEmissivity) * downwardWPerM2[ground]
  const upwardWPerM2 = Float64Array.from({ length: count }, (_, level) => {
    if (level === ground) return surfaceEmission
    let flux = (surfaceEmission + reflected) * path(level, ground)
    for (let layer = level; layer < ground; layer++) flux += upwardSource[layer] * (path(level, layer) - path(level, layer + 1))
    return flux
  })
  return stockLongwaveFluxes(upwardWPerM2, downwardWPerM2)
}
