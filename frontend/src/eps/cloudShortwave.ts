export interface LiquidCloudProfile {
  readonly layerCloudFraction: Float64Array
  readonly inCloudLiquidWaterPathKgPerM2: Float64Array
  readonly albedoFit?: LiquidCloudAlbedoFit
}

export interface LiquidCloudAlbedoFit {
  readonly visibleBackscatter: number
  readonly nearInfraredBackscatter: number
  readonly nearInfraredAbsorption: number
}

const t21AlbedoFit: LiquidCloudAlbedoFit = {
  visibleBackscatter: 0.0641, nearInfraredBackscatter: 0.045, nearInfraredAbsorption: 0.0045,
}
const cloudOpticalWaterOffsetGPerM2 = 1.5
const minimumNearInfraredAbsorption = 1e-4

export interface ShortwaveTransfer {
  readonly reflectance: number
  readonly transmittance: number
}

export interface ShortwaveLayer {
  readonly fromAbove: ShortwaveTransfer
  readonly fromBelow: ShortwaveTransfer
}

/** Evaluate shortwave reflectance and transmittance for a liquid cloud in one band and direction. */
export function liquidCloudShortwaveTransfer(opticalDepth: number, zenithCosine: number, band: 'visible' | 'near-infrared',
  fit = t21AlbedoFit, maximumAttenuationDepth = Infinity): ShortwaveTransfer {
  if (opticalDepth === 0) return { reflectance: 0, transmittance: 1 }
  const angleFactor = Math.sqrt(zenithCosine)
  if (band === 'visible') {
    const transmittance = 1 / (1 + fit.visibleBackscatter * opticalDepth / angleFactor)
    return { reflectance: 1 - transmittance, transmittance }
  }
  const logInverseDepth = Math.log(1000) - Math.log(opticalDepth)
  const absorption = Math.max(minimumNearInfraredAbsorption,
    Math.min(1, fit.nearInfraredAbsorption * zenithCosine ** 2 * logInverseDepth))
  const backscatter = fit.nearInfraredBackscatter * angleFactor / Math.log(3 + 0.1 * opticalDepth) * (1 - absorption)
  const attenuation = Math.sqrt(absorption * (absorption + 2 * backscatter))
  const effectiveDepth = Math.min(maximumAttenuationDepth, opticalDepth * attenuation / zenithCosine)
  const escaped = Math.exp(-effectiveDepth)
  const absorbedOrScattered = -Math.expm1(-2 * effectiveDepth)
  const denominator = attenuation * (1 + escaped ** 2) + (absorption + backscatter) * absorbedOrScattered
  return { reflectance: backscatter * absorbedOrScattered / denominator, transmittance: 2 * attenuation * escaped / denominator }
}

/** Validate the liquid cloud profile shape and optional optical coefficients. */
export function requireLiquidCloudProfile(profile: LiquidCloudProfile, layers: number) {
  const { layerCloudFraction, inCloudLiquidWaterPathKgPerM2, albedoFit } = profile
  if (layerCloudFraction.length !== layers || inCloudLiquidWaterPathKgPerM2.length !== layers) {
    throw new RangeError('Invalid shortwave cloud column dimensions')
  }
  if (albedoFit && ![albedoFit.visibleBackscatter, albedoFit.nearInfraredBackscatter, albedoFit.nearInfraredAbsorption]
    .every(coefficient => coefficient >= 0 && coefficient <= 1)) {
    throw new RangeError('Invalid cloud albedo fit coefficients')
  }
}

/** Compute the per-layer optical depth from the in-cloud liquid water path. */
export function liquidCloudOpticalDepth(profile: LiquidCloudProfile, layers: number, maximumWaterPathKgPerM2 = Infinity) {
  requireLiquidCloudProfile(profile, layers)
  const { layerCloudFraction, inCloudLiquidWaterPathKgPerM2 } = profile
  return layerCloudFraction.map((fraction, layer) => {
    const waterPath = inCloudLiquidWaterPathKgPerM2[layer]
    if (!(fraction >= 0 && fraction <= 1) || !Number.isFinite(waterPath) || waterPath < 0) {
      throw new RangeError(`Invalid shortwave cloud properties in layer ${layer}`)
    }
    return fraction > 0 ? 2 * Math.log10(1000 * Math.min(maximumWaterPathKgPerM2, waterPath) + cloudOpticalWaterOffsetGPerM2) ** 3.9 : 0
  })
}

/** Combine clear and cloudy transfer using the supplied gas absorption factors. */
export function mixCloudWithGas(transfer: ShortwaveTransfer, fraction: number, sameDirectionGas: number, reflectedGas: number): ShortwaveTransfer {
  return {
    reflectance: reflectedGas * fraction * transfer.reflectance,
    transmittance: sameDirectionGas * (1 - fraction * (1 - transfer.transmittance)),
  }
}

/** Combine a cloudy layer's optical properties with clear-sky water-vapor transmission. */
export function mixCloudWithVapor(transfer: ShortwaveTransfer, fraction: number, clearTransmission: number): ShortwaveTransfer {
  return {
    reflectance: fraction * transfer.reflectance,
    transmittance: (1 - fraction) * clearTransmission + fraction * transfer.transmittance,
  }
}

/** Evaluate the multiple-reflection denominator without subtracting two nearly equal values. */
function reflectionDenominator(fromBelow: ShortwaveTransfer, reflectanceBelow: number) {
  return (1 - fromBelow.reflectance) + fromBelow.reflectance * (1 - reflectanceBelow)
}

/** Combine layer optics and surface reflection into fluxes at the column interfaces. */
export function addShortwaveLayers(layers: readonly ShortwaveLayer[], albedo: number, incomingWPerM2: number) {
  const reflectance = new Float64Array(layers.length + 1)
  const downwardFactor = new Float64Array(layers.length)
  reflectance[layers.length] = albedo
  for (let level = layers.length - 1; level >= 0; level--) {
    const { fromAbove, fromBelow } = layers[level]
    const below = reflectance[level + 1]
    const denominator = reflectionDenominator(fromBelow, below)
    downwardFactor[level] = denominator > 0 ? fromAbove.transmittance / denominator : 0
    reflectance[level] = Math.min(1, fromAbove.reflectance + fromBelow.transmittance * below * downwardFactor[level])
  }
  const downward = new Float64Array(reflectance.length)
  downward[0] = incomingWPerM2
  for (let level = 1; level < downward.length; level++) downward[level] = downward[level - 1] * downwardFactor[level - 1]
  return { downward, upward: downward.map((value, level) => value * reflectance[level]) }
}
