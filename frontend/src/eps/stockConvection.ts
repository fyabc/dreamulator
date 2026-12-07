import { diffuseColumn } from './columnDiffusion'
import type { DryCoreConfig } from './dryCore'
import { stockTetensSaturation, TRIPLE_POINT_K } from './moistColumn'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import type { StockSurface } from './stockBoundaryLayer'
import type { StockThermalColumn } from './stockRainPhysics'
import { stockMoistHeatCapacityJPerKgK, stockSublimationHeatJPerKg, stockVaporizationHeatJPerKg,
  stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'

const shallowTopPressurePa = 70_000
const deepConvectionPressureLimitPa = 999_999
const shallowDiffusivityM2PerS = 10
const bottomLayer = SIGMA_LAYER_COUNT - 1

type ConvectionConstants = Pick<DryCoreConfig, 'gravityMPerS2' | 'gasConstantJPerKgK' | 'specificHeatJPerKgK'>

interface StockConvectionInput {
  readonly base: StockThermalColumn
  readonly predicted: StockThermalColumn
  readonly waterSupplyKgPerM2: Float64Array
  readonly transportSupplyKgPerM2: Float64Array
  readonly pressurePa: number
  readonly surface: Pick<StockSurface, 'skinTemperatureK' | 'saturationSpecificHumidityKgPerKg'>
  readonly physicalSpanS: number
}

type SaturationAt = (temperatureK: number, level: number, form: 'multiply' | 'divide',
  derivativeCorrection?: number) => ReturnType<typeof stockTetensSaturation>

/** Recover the parcel's saturated temperature and humidity with the stock iteration order. */
function liftSaturatedParcel(temperatureK: number, humidity: number, level: number, dryHeatCapacity: number,
  saturationAt: SaturationAt, precedingCorrection?: number) {
  // The first solve at the source layer uses the lifted parcel's last correction.
  let saturation = saturationAt(temperatureK, level, precedingCorrection === undefined ? 'multiply' : 'divide', precedingCorrection)
  if (humidity <= saturation.specificHumidity) return undefined
  const latentHeat = temperatureK < TRIPLE_POINT_K ? stockSublimationHeatJPerKg : stockVaporizationHeatJPerKg
  const heating = latentHeat / stockMoistHeatCapacityJPerKgK(dryHeatCapacity, humidity)
  const firstCondensed = (humidity - saturation.specificHumidity) / (1 + heating * saturation.derivativePerK)
  temperatureK += heating * firstCondensed
  humidity -= firstCondensed
  saturation = saturationAt(temperatureK, level, 'multiply')
  const secondCondensed = (humidity - saturation.specificHumidity) / (1 + heating * saturation.derivativePerK)
  return { temperatureK: temperatureK + heating * secondCondensed, humidity: humidity - secondCondensed,
    lastSaturationKgPerKg: saturation.specificHumidity, lastCorrection: saturation.correction }
}

/** Extend and diffusively mix the shallow cloud layer using the reference entrainment criterion. */
function mixStockShallowConvection({ pressurePa, predicted, physicalSpanS }: StockConvectionInput, constants: ConvectionConstants,
  top: number, source: number, exner: Float64Array, saturationAt: SaturationAt): StockThermalColumn {
  const { temperatureK, specificHumidityKgPerKg } = predicted
  let mixingTop = top
  for (let level = top + 1; level < bottomLayer && pressurePa * SIGMA_CENTERS[level] < shallowTopPressurePa; level++) mixingTop = level
  const gas = constants.gasConstantJPerKgK
  const kappa = gas / constants.specificHeatJPerKgK
  const gain = shallowDiffusivityM2PerS * physicalSpanS * (constants.gravityMPerS2 / gas) ** 2
  /** Diagnose layer humidity relative to saturation using the shallow scheme's arithmetic. */
  const relativeHumidity = (level: number) => specificHumidityKgPerKg[level]
    / saturationAt(temperatureK[level], level, 'multiply').specificHumidity
  const vaporExchange = Float64Array.from({ length: bottomLayer }, (_, upper) => {
    const sigmaFace = (upper + 1) * SIGMA_LAYER_WIDTH
    const meanTemperatureK = (temperatureK[upper] + temperatureK[upper + 1]) / 2
    const exchange = gain * (sigmaFace / meanTemperatureK) ** 2 / SIGMA_LAYER_WIDTH
    if (upper >= mixingTop && upper < source) return exchange
    if (upper + 1 !== mixingTop) return 0
    const aboveHumidity = relativeHumidity(upper)
    return exchange * Math.abs((aboveHumidity - 0.8) / 0.2 * (relativeHumidity(upper + 1) - aboveHumidity))
  })
  const widths = new Float64Array(SIGMA_LAYER_COUNT).fill(SIGMA_LAYER_WIDTH)
  const mixedTheta = diffuseColumn(temperatureK.map((temperature, level) => temperature / exner[level]),
    widths.map((width, level) => width * exner[level]), vaporExchange.map((exchange, upper) => exchange * ((upper + 1) * SIGMA_LAYER_WIDTH) ** kappa))
  return { temperatureK: mixedTheta.map((theta, level) => theta * exner[level]),
    specificHumidityKgPerKg: diffuseColumn(specificHumidityKgPerKg, widths, vaporExchange) }
}

/** Diagnose deep or shallow Kuo convection and apply its moisture and heating effects. */
export function convectStockColumn(input: StockConvectionInput, constants: ConvectionConstants) {
  const { base, predicted, pressurePa, surface, waterSupplyKgPerM2, transportSupplyKgPerM2 } = input
  const { temperatureK, specificHumidityKgPerKg } = predicted
  const kappa = constants.gasConstantJPerKgK / constants.specificHeatJPerKgK
  const gasRatio = constants.gasConstantJPerKgK / stockWaterVaporGasConstantJPerKgK
  const layerMass = pressurePa * SIGMA_LAYER_WIDTH / constants.gravityMPerS2
  const exner = Float64Array.from(SIGMA_CENTERS, sigma => sigma ** kappa)
  /** Compute the adiabatic temperature scale for the lift from one layer to the next. */
  const liftFactor = (upper: number) => (SIGMA_CENTERS[upper] / SIGMA_CENTERS[upper + 1]) ** kappa
  /** Evaluate stock saturation at the selected layer using the caller's arithmetic form. */
  const saturationAt: SaturationAt = (temperature, level, form, derivativeCorrection) =>
    stockTetensSaturation(temperature, pressurePa * SIGMA_CENTERS[level], gasRatio, form, derivativeCorrection)
  /** Read the saturation specific humidity of the undisturbed environment. */
  const environmentSaturation = (level: number) => saturationAt(temperatureK[level], level, 'divide').specificHumidity
  /** Evaluate the moist heat capacity using the base layer humidity. */
  const heatCapacity = (level: number) => stockMoistHeatCapacityJPerKgK(constants.specificHeatJPerKgK, base.specificHumidityKgPerKg[level])
  const warmingTarget = new Float64Array(SIGMA_LAYER_COUNT)
  const moisteningTarget = new Float64Array(SIGMA_LAYER_COUNT)
  const condensate = { liquidKgPerM2: new Float64Array(SIGMA_LAYER_COUNT), snowKgPerM2: new Float64Array(SIGMA_LAYER_COUNT) }
  const cloudLayerFlags = new Uint8Array(SIGMA_LAYER_COUNT)
  let warmingEnergyTarget = 0
  let moisteningWaterTarget = 0
  let relativeHumiditySum = 0
  let humidLayerCount = 0
  /** Store the parcel-derived heating and moistening targets for one convective layer. */
  function addTarget(level: number, parcelTemperature: number, targetHumidity: number, saturation: number) {
    warmingTarget[level] = parcelTemperature - temperatureK[level]
    moisteningTarget[level] = Math.max(0, targetHumidity - specificHumidityKgPerKg[level])
    warmingEnergyTarget += layerMass * heatCapacity(level) * warmingTarget[level]
    moisteningWaterTarget += layerMass * moisteningTarget[level]
    relativeHumiditySum += Math.min(1, specificHumidityKgPerKg[level] / saturation)
    humidLayerCount++
  }

  let parcel: ReturnType<typeof liftSaturatedParcel>
  let source = SIGMA_LAYER_COUNT
  let top = bottomLayer
  const liftedSkinTemperature = surface.skinTemperatureK * exner[bottomLayer]
  if (waterSupplyKgPerM2[bottomLayer] > 0 && liftedSkinTemperature > temperatureK[bottomLayer]) {
    const bottomSaturation = environmentSaturation(bottomLayer)
    const liftedSkinHumidity = surface.saturationSpecificHumidityKgPerKg * Math.min(1, specificHumidityKgPerKg[bottomLayer] / bottomSaturation)
    parcel = liftSaturatedParcel(liftedSkinTemperature, liftedSkinHumidity, bottomLayer, constants.specificHeatJPerKgK, saturationAt)
    if (parcel) addTarget(top, parcel.temperatureK, bottomSaturation, bottomSaturation)
  }
  for (let level = bottomLayer; !parcel && level > 0; level--) {
    if (waterSupplyKgPerM2[level] <= 0) continue
    const above = level - 1
    const lifted = liftSaturatedParcel(temperatureK[level] * liftFactor(above), specificHumidityKgPerKg[level],
      above, constants.specificHeatJPerKgK, saturationAt)
    if (!lifted || lifted.temperatureK <= temperatureK[above]) continue
    parcel = lifted
    source = level
    top = above
    const cloudSaturation = environmentSaturation(top)
    addTarget(top, parcel.temperatureK, cloudSaturation, cloudSaturation)
    const equilibratedSource = liftSaturatedParcel(temperatureK[source], specificHumidityKgPerKg[source], source,
      constants.specificHeatJPerKgK, saturationAt, parcel.lastCorrection)
    if (equilibratedSource) addTarget(source, equilibratedSource.temperatureK, equilibratedSource.humidity, equilibratedSource.lastSaturationKgPerKg)
  }
  if (!parcel) return { column: predicted, condensate, cloudLayerFlags, kind: 'none' as const }

  for (let above = top - 1; above >= 0; above--) {
    const lifted = liftSaturatedParcel(parcel.temperatureK * liftFactor(above), parcel.humidity,
      above, constants.specificHeatJPerKgK, saturationAt)
    if (!lifted || lifted.temperatureK <= temperatureK[above]) break
    parcel = lifted
    top = above
    const saturation = environmentSaturation(top)
    addTarget(top, parcel.temperatureK, saturation, saturation)
  }

  let availableWater = 0
  const bottom = Math.min(bottomLayer, source)
  for (let level = bottom; level >= top; level--) availableWater += waterSupplyKgPerM2[level]
  if (!(availableWater > 0) || pressurePa * SIGMA_CENTERS[top] > deepConvectionPressureLimitPa) {
    const column = mixStockShallowConvection(input, constants, top, source, exner, saturationAt)
    return { column, condensate, cloudLayerFlags, kind: 'shallow' as const }
  }

  const meanHumidity = relativeHumiditySum / humidLayerCount
  const beta = meanHumidity >= 0 ? (1 - meanHumidity) ** 3 : 1
  const heatFraction = warmingEnergyTarget > 0 ? availableWater * (1 - beta) * stockVaporizationHeatJPerKg / warmingEnergyTarget : 0
  const moistureFraction = moisteningWaterTarget > 0 ? availableWater * beta / moisteningWaterTarget : 0
  const column = { temperatureK: temperatureK.slice(), specificHumidityKgPerKg: specificHumidityKgPerKg.slice() }
  for (let level = top; level <= bottom; level++) {
    const warmingK = heatFraction * warmingTarget[level]
    column.temperatureK[level] += warmingK
    column.specificHumidityKgPerKg[level] = base.specificHumidityKgPerKg[level] + moistureFraction * moisteningTarget[level]
      - transportSupplyKgPerM2[level] / layerMass
    const rain = warmingK * layerMass * heatCapacity(level) / stockVaporizationHeatJPerKg
    condensate.liquidKgPerM2[level] = rain
    if (rain > 0) cloudLayerFlags[level] = level === top && SIGMA_CENTERS[level] < 0.4 ? 2 : 1
  }
  return { column, condensate, cloudLayerFlags, kind: 'deep' as const }
}
