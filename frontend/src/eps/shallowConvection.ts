import { diffuseColumnScalars } from './columnDiffusion'
import { tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K, type MoistColumnLayer } from './moistColumn'

const shallowDiffusivityM2PerS = 10
const shallowCapPressurePa = 70_000
const entrainmentReferenceHumidity = 0.8

interface ShallowColumnForcing {
  readonly stepS: number
  readonly sourceLayer: number
  readonly surfacePressurePa: number
  readonly gravityMPerS2: number
  readonly gasConstantJPerKgK: number
  readonly specificHeatJPerKgK: number
}

/** Diagnose shallow-cloud entrainment diffusivity from the humidity contrast. */
export function shallowEntrainmentDiffusivityM2PerS(aboveRelativeHumidity: number, cloudRelativeHumidity: number) {
  return shallowDiffusivityM2PerS * Math.abs((aboveRelativeHumidity - entrainmentReferenceHumidity)
    * (cloudRelativeHumidity - aboveRelativeHumidity)) / (1 - entrainmentReferenceHumidity)
}

/** Mix heat and moisture over the diagnosed shallow convection layers. */
export function mixShallowConvectionColumn(layers: readonly MoistColumnLayer[], forcing: ShallowColumnForcing) {
  const { stepS, surfacePressurePa, sourceLayer,
    gravityMPerS2, gasConstantJPerKgK, specificHeatJPerKgK } = forcing
  if (!(Number.isFinite(stepS) && stepS >= 0)) throw new RangeError('Invalid shallow convection time step')
  if (!Number.isInteger(sourceLayer) || sourceLayer < 0 || sourceLayer >= layers.length) {
    throw new RangeError('Invalid shallow convection source layer')
  }
  if (sourceLayer === 0 || stepS === 0) return undefined
  const kappa = gasConstantJPerKgK / specificHeatJPerKgK
  /** Convert pressure relative to the surface to the Exner function. */
  const exner = (pressurePa: number) => (pressurePa / surfacePressurePa) ** kappa
  const firstBelowCap = layers.findIndex(layer => layer.pressurePa >= shallowCapPressurePa)
  if (firstBelowCap < 0 || sourceLayer < firstBelowCap) return undefined
  const cloudTop = Math.max(0, firstBelowCap - 1)
  const dryToVaporGasRatio = gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K
  /** Compute relative humidity from the layer mixing ratio and Tetens saturation. */
  const relativeHumidity = (layer: MoistColumnLayer) => layer.mixingRatioKgPerKg / (1 + layer.mixingRatioKgPerKg)
    / tetensSaturation(layer.temperatureK, layer.pressurePa, dryToVaporGasRatio).specificHumidity
  const entrainment = cloudTop === 0 ? 0
    : shallowEntrainmentDiffusivityM2PerS(relativeHumidity(layers[cloudTop - 1]), relativeHumidity(layers[cloudTop]))
  /** Compute a layer's virtual temperature from its dry-air mixing ratio. */
  const virtualTemperatureK = (layer: MoistColumnLayer) => layer.temperatureK
    * (1 + layer.mixingRatioKgPerKg / dryToVaporGasRatio) / (1 + layer.mixingRatioKgPerKg)
  const vaporExchange = new Float64Array(sourceLayer)
  const heatExchange = new Float64Array(vaporExchange.length)
  for (let upper = Math.max(0, cloudTop - 1); upper < vaporExchange.length; upper++) {
    const above = layers[upper]
    const below = layers[upper + 1]
    const interfacePressurePa = (above.pressurePa + below.pressurePa) / 2
    const virtualThermalScale = gasConstantJPerKgK * (virtualTemperatureK(above) + virtualTemperatureK(below)) / 2
    const spacingM = virtualThermalScale / gravityMPerS2 * Math.log(below.pressurePa / above.pressurePa)
    const dryDensityKgPerM3 = interfacePressurePa / virtualThermalScale
      * (1 / (1 + above.mixingRatioKgPerKg) + 1 / (1 + below.mixingRatioKgPerKg)) / 2
    const diffusivityM2PerS = upper < cloudTop ? entrainment : shallowDiffusivityM2PerS
    vaporExchange[upper] = dryDensityKgPerM3 * diffusivityM2PerS * stepS / spacingM
    heatExchange[upper] = vaporExchange[upper] * exner(interfacePressurePa)
  }
  const active = sourceLayer === layers.length - 1 ? layers : layers.slice(0, sourceLayer + 1)
  const result = diffuseColumnScalars(active, Float64Array.from(active, layer => layer.dryAirMassKgPerM2),
    Float64Array.from(active, layer => exner(layer.pressurePa)), vaporExchange, heatExchange)
  if (active === layers) return result
  const warmingK = new Float64Array(layers.length)
  warmingK.set(result.warmingK)
  return { layers: result.layers.concat(layers.slice(sourceLayer + 1)), warmingK }
}
