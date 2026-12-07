import type { MoistColumnLayer } from './moistColumn'

interface NeutralBlock {
  readonly first: number
  readonly last: number
  readonly dryMass: number
  readonly heatWeight: number
  readonly massWeightedTemperature: number
  readonly waterMass: number
}

/** Mix unstable dry layers until the column is statically stable. */
export function adjustDryConvectionColumn(
  layers: readonly MoistColumnLayer[], surfacePressurePa: number, kappa: number,
) {
  if (!(Number.isFinite(surfacePressurePa) && surfacePressurePa > 0 && kappa > 0 && kappa < 1)) {
    throw new RangeError('Invalid pressure or dry adiabatic exponent')
  }
  let previousPressurePa = 0
  const pressureFactors = new Float64Array(layers.length)
  const blocks: NeutralBlock[] = []
  for (const [index, layer] of layers.entries()) {
    const { pressurePa, temperatureK, dryAirMassKgPerM2, mixingRatioKgPerKg } = layer
    if (!(pressurePa > previousPressurePa && pressurePa <= surfacePressurePa && Number.isFinite(temperatureK)
      && temperatureK > 0 && Number.isFinite(dryAirMassKgPerM2) && dryAirMassKgPerM2 > 0
      && Number.isFinite(mixingRatioKgPerKg) && mixingRatioKgPerKg >= 0)) {
      throw new RangeError('Invalid column for dry convective adjustment')
    }
    previousPressurePa = pressurePa
    const pressureFactor = (pressurePa / surfacePressurePa) ** kappa
    pressureFactors[index] = pressureFactor
    let block: NeutralBlock = { first: index, last: index, dryMass: dryAirMassKgPerM2,
      heatWeight: dryAirMassKgPerM2 * pressureFactor, massWeightedTemperature: dryAirMassKgPerM2 * temperatureK,
      waterMass: dryAirMassKgPerM2 * mixingRatioKgPerKg }
    while (blocks.length > 0) {
      const upper = blocks[blocks.length - 1]
      if (upper.massWeightedTemperature / upper.heatWeight >= block.massWeightedTemperature / block.heatWeight) break
      blocks.pop()
      block = { first: upper.first, last: block.last, dryMass: upper.dryMass + block.dryMass,
        heatWeight: upper.heatWeight + block.heatWeight,
        massWeightedTemperature: upper.massWeightedTemperature + block.massWeightedTemperature,
        waterMass: upper.waterMass + block.waterMass }
    }
    blocks.push(block)
  }
  if (blocks.length === layers.length) return undefined
  const adjusted = layers.slice()
  const warmingK = new Float64Array(layers.length)
  for (const block of blocks) {
    if (block.first === block.last) continue
    const potentialTemperatureK = block.massWeightedTemperature / block.heatWeight
    const mixingRatioKgPerKg = block.waterMass / block.dryMass
    for (let index = block.first; index <= block.last; index++) {
      const temperatureK = potentialTemperatureK * pressureFactors[index]
      warmingK[index] = temperatureK - layers[index].temperatureK
      adjusted[index] = { ...layers[index], temperatureK, mixingRatioKgPerKg }
    }
  }
  return { layers: adjusted, warmingK }
}
