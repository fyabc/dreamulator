import { cloudLongwaveLayerTransmission, type CloudLongwaveColumn } from './cloudLongwave.ts'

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
  const ozoneAbsorption = ozone === 0 ? 0 : ozone <= 0.01 ? ozoneLine(ozone) : ozoneAtJoin + 0.0212 * Math.log10(ozone / 0.01)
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

/** Prepare gas columns independently of the radiation sources. */
function prepareStockLongwaveClearPath(column: StockLongwaveColumn, centerPressure: Float64Array) {
  const { interfacePressurePa: pressure, waterVaporMassFraction, ozoneMassFraction,
    gravityMPerS2, carbonDioxideMoleFraction, waterContinuumPerGPerCm2 } = column
  const ground = centerPressure.length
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

  return (upper: number, lower: number) => stockClearLongwavePath(water[lower] - water[upper], carbon[lower] - carbon[upper],
    ozone[lower] - ozone[upper], waterContinuumPerGPerCm2)
}

/** Prepare optical paths independently of the radiation sources. */
function prepareStockLongwavePaths(column: StockLongwaveColumn, centerPressure: Float64Array, cloudLayer: Float64Array) {
  const count = centerPressure.length + 1
  const clear = prepareStockLongwaveClearPath(column, centerPressure)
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
  return { path: (upper: number, lower: number) => transmission[upper * count + lower], clearFromTop }
}

/** Compute only the paths used by an isothermal column's boundary fluxes. */
function createIsothermalBoundaryPlan(column: StockLongwaveColumn, centerPressure: Float64Array, cloudLayer: Float64Array) {
  const clear = prepareStockLongwaveClearPath(column, centerPressure)
  const layers = centerPressure.length
  const fromTop = new Float64Array(layers + 1)
  const toSurface = new Float64Array(layers + 1)
  fromTop[0] = toSurface[layers] = 1
  let product = 1
  for (let i = 0; i < layers; i++) {
    product *= cloudLayer[i]
    fromTop[i + 1] = clear(0, i + 1) * product
  }
  toSurface[0] = fromTop[layers]
  for (let i = 1; i < layers; i++) {
    let suffix = 1
    for (let j = i; j < layers; j++) suffix *= cloudLayer[j]
    toSurface[i] = clear(i, layers) * suffix
  }
  const upWeight = cloudLayer.map((_, i) => fromTop[i] - fromTop[i + 1])
  const downWeight = cloudLayer.map((_, i) => toSurface[i + 1] - toSurface[i])
  const emission = new Float64Array(layers)
  const { surfaceEmissivity } = column
  const escape = fromTop[layers]
  if (!Number.isFinite(escape) || upWeight.some(value => !Number.isFinite(value))
    || downWeight.some(value => !Number.isFinite(value))) throw new RangeError('Invalid stock longwave transmission')
  return (temperature: Float64Array, surfaceK: number) => {
    if (temperature.length !== layers || !(surfaceK > 0 && Number.isFinite(surfaceK))) {
      throw new RangeError('Invalid stock longwave temperature profile')
    }
    let downwardAtSurfaceWm2 = 0
    for (let i = 0; i < layers; i++) {
      emission[i] = 5.67e-8 * temperature[i] ** 4
      if (!(temperature[i] > 0 && Number.isFinite(emission[i]))) throw new RangeError(`Invalid stock longwave layer ${i}`)
      downwardAtSurfaceWm2 += downWeight[i] * emission[i]
    }
    const emitted = surfaceEmissivity * (5.67e-8 * surfaceK ** 4)
    const reflected = (1 - surfaceEmissivity) * downwardAtSurfaceWm2
    let outgoingAtTopWm2 = (emitted + reflected) * escape
    for (let i = 0; i < layers; i++) outgoingAtTopWm2 += upWeight[i] * emission[i]
    const surfaceHeatingWm2 = downwardAtSurfaceWm2 - emitted
    return { downwardAtSurfaceWm2, outgoingAtTopWm2, surfaceHeatingWm2,
      atmosphericHeatingWm2: -outgoingAtTopWm2 - surfaceHeatingWm2 }
  }
}

/** Build each layer's directional source for the prepared optical paths. */
function stockLongwaveSources(center: Float64Array, face: Float64Array,
  clearFromTop: Float64Array, cloudLayer: Float64Array) {
  const ground = center.length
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

  return { upwardSource, downwardSource }
}

/** Integrate stock longwave transfer through gases, clouds and the emitting surface. */
export function solveStockLongwaveColumn(column: StockLongwaveColumn) {
  const { surfaceEmissivity } = column
  const { center, face, skin, centerPressure, cloudLayer } = prepareStockLongwaveEmission(column)
  const { path, clearFromTop } = prepareStockLongwavePaths(column, centerPressure, cloudLayer)
  const { upwardSource, downwardSource } = stockLongwaveSources(center, face, clearFromTop, cloudLayer)
  const ground = center.length
  const downwardWPerM2 = Float64Array.from({ length: ground + 1 }, (_, level) => downwardSource.subarray(0, level)
    .reduce((total, source, layer) => total + source * (path(layer + 1, level) - path(layer, level)), 0))
  const surfaceEmission = surfaceEmissivity * skin
  const reflected = (1 - surfaceEmissivity) * downwardWPerM2[ground]
  const upwardWPerM2 = Float64Array.from({ length: ground + 1 }, (_, level) => {
    if (level === ground) return surfaceEmission
    let flux = (surfaceEmission + reflected) * path(level, ground)
    for (let layer = level; layer < ground; layer++) flux += upwardSource[layer] * (path(level, layer) - path(level, layer + 1))
    return flux
  })
  return stockLongwaveFluxes(upwardWPerM2, downwardWPerM2)
}

/** Reuse fixed pressure, gas and cloud optics while a coarse thermal column iterates. */
export function createStockLongwaveBoundaryPlan(column: StockLongwaveColumn,
  layerEmission: 'stock' | 'isothermal' = 'stock') {
  const basis = layerEmission === 'isothermal' ? column
    : { ...column, interfacePressurePa: column.interfacePressurePa.slice(),
      waterVaporMassFraction: column.waterVaporMassFraction.slice(), ozoneMassFraction: column.ozoneMassFraction.slice() }
  const scratch = createStockLongwaveEmissionScratch(column.layerTemperatureK.length)
  const { centerPressure, cloudLayer } = prepareStockLongwaveEmission(basis, scratch)
  if (layerEmission === 'isothermal') return createIsothermalBoundaryPlan(basis, centerPressure, cloudLayer)
  const { path, clearFromTop } = prepareStockLongwavePaths(basis, centerPressure, cloudLayer)
  const fixedCloud = cloudLayer.slice()
  const ground = column.layerTemperatureK.length
  const toSpace = path(0, ground)
  const { surfaceEmissivity } = column
  return (layerTemperatureK: Float64Array, surfaceTemperatureK: number) => {
    const { center, face, skin } = prepareStockLongwaveEmission({
      ...basis, layerTemperatureK, surfaceTemperatureK, cloud: undefined,
    }, scratch)
    const { upwardSource, downwardSource } = stockLongwaveSources(center, face, clearFromTop, fixedCloud)
    let downwardAtSurfaceWm2 = 0
    for (let layer = 0; layer < ground; layer++) {
      downwardAtSurfaceWm2 += downwardSource[layer] * (path(layer + 1, ground) - path(layer, ground))
    }
    const emitted = surfaceEmissivity * skin
    const reflected = (1 - surfaceEmissivity) * downwardAtSurfaceWm2
    let outgoingAtTopWm2 = (emitted + reflected) * toSpace
    for (let layer = 0; layer < ground; layer++) {
      outgoingAtTopWm2 += upwardSource[layer] * (path(0, layer) - path(0, layer + 1))
    }
    const surfaceHeatingWm2 = downwardAtSurfaceWm2 - emitted
    return { downwardAtSurfaceWm2, outgoingAtTopWm2, surfaceHeatingWm2,
      atmosphericHeatingWm2: -outgoingAtTopWm2 - surfaceHeatingWm2 }
  }
}
