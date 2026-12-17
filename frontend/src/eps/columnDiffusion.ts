import type { MoistColumnLayer } from './moistColumn.ts'

/** Solve the implicit exchange between adjacent layers for a capacity-weighted column field. */
export function diffuseColumn(values: Float64Array, capacity: Float64Array, exchange: Float64Array) {
  const means = values.slice()
  const downstreamWeights = new Float64Array(exchange.length)
  let effectiveCapacity = capacity[0]
  for (const [upper, coupling] of exchange.entries()) {
    const lower = upper + 1
    const downstreamWeight = coupling / (effectiveCapacity + coupling)
    const transmittedCapacity = downstreamWeight * effectiveCapacity
    effectiveCapacity = capacity[lower] + transmittedCapacity
    means[lower] += transmittedCapacity / effectiveCapacity * (means[upper] - means[lower])
    downstreamWeights[upper] = downstreamWeight
  }
  for (let upper = exchange.length - 1; upper >= 0; upper--) {
    means[upper] += downstreamWeights[upper] * (means[upper + 1] - means[upper])
  }
  return means
}

/** Diffuse potential temperature and water vapor using their respective layer capacities. */
export function diffuseColumnScalars(layers: readonly MoistColumnLayer[], mass: Float64Array, layerExner: Float64Array,
  vaporExchange: Float64Array, heatExchange: Float64Array) {
  const theta = Float64Array.from(layers, (layer, index) => layer.temperatureK / layerExner[index])
  const mixedTheta = diffuseColumn(theta, mass.map((value, index) => value * layerExner[index]), heatExchange)
  const vapor = diffuseColumn(Float64Array.from(layers, layer => layer.mixingRatioKgPerKg), mass, vaporExchange)
  const warmingK = new Float64Array(layers.length)
  const mixed = layers.map((layer, index) => {
    const temperatureK = layer.temperatureK + layerExner[index] * (mixedTheta[index] - theta[index])
    warmingK[index] = temperatureK - layer.temperatureK
    return { ...layer, temperatureK, mixingRatioKgPerKg: vapor[index] }
  })
  return { layers: mixed, warmingK }
}
