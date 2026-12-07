import { liquidCloudOpticalDepth, liquidCloudShortwaveTransfer, type LiquidCloudProfile, type ShortwaveLayer } from './cloudShortwave'
import type { RadiativePaths } from './radiativePaths'
import type { ShortwaveForcing } from './shortwaveColumn'

export const stockShortwaveCloudCoefficients = { visibleBackscatter: 0.077, nearInfraredBackscatter: 0.065, nearInfraredAbsorption: 0.0055 }
export const stockShortwaveStandardAirColumnKgPerM2 = 100_000 / 9.80665
export const stockShortwaveMinimumIncidentWPerM2 = 1e-6
const ozoneStandardDensityRatio = (0.0479982 * 101_325 / (8.31446261815324 * 273.15)) / 2.14

/** Combine downward and upward transfer and ground reflection for one shortwave band. */
function addBand(layers: readonly ShortwaveLayer[], incident: number, albedo: number, upward: Float64Array, downward: Float64Array) {
  const count = layers.length + 1
  const directDown = new Float64Array(count)
  const upperDiffuseReflectance = new Float64Array(count)
  directDown[0] = incident
  for (const [level, { fromAbove, fromBelow }] of layers.entries()) {
    const feedback = 1 - upperDiffuseReflectance[level] * fromBelow.reflectance
    directDown[level + 1] = directDown[level] * fromAbove.transmittance / feedback
    upperDiffuseReflectance[level + 1] = fromBelow.reflectance
      + fromBelow.transmittance * upperDiffuseReflectance[level] * fromAbove.transmittance / feedback
  }
  let directReflectance = albedo
  let diffuseReflectance = albedo
  for (let level = count - 1; level >= 0; level--) {
    const down = directDown[level] / (1 - upperDiffuseReflectance[level] * diffuseReflectance)
    downward[level] += down
    upward[level] += down * directReflectance
    if (level === 0) break
    const { fromAbove, fromBelow } = layers[level - 1]
    const returnFactor = fromBelow.transmittance / (1 - diffuseReflectance * fromBelow.reflectance)
    directReflectance = fromAbove.reflectance + fromAbove.transmittance * directReflectance * returnFactor
    diffuseReflectance = fromBelow.reflectance + fromBelow.transmittance * diffuseReflectance * returnFactor
  }
}

/** Compute stock shortwave fluxes from the solar geometry, gas paths, clouds and surface. */
export function solveStockShortwaveColumn(paths: RadiativePaths, input: ShortwaveForcing, cloud?: LiquidCloudProfile) {
  const { incomingShortwaveWPerM2, zenithCosine, visibleIrradianceFraction, visibleSurfaceAlbedo, nearInfraredSurfaceAlbedo,
    rayleighSpectralScale } = input
  const count = paths.solarWaterCm.length
  const ground = count - 1
  if (ground < 1 || paths.solarOzoneCmStp.length !== count) throw new RangeError('Invalid stock shortwave paths')
  requireStockShortwaveForcing(input)
  const fractions = cloud?.layerCloudFraction ?? new Float64Array(ground)
  const depth = cloud ? liquidCloudOpticalDepth(cloud, ground, 1) : new Float64Array(ground)
  const downwardWPerM2 = new Float64Array(count)
  const upwardWPerM2 = new Float64Array(count)
  if (incomingShortwaveWPerM2 > stockShortwaveMinimumIncidentWPerM2) {
    const aboveClear = new Float64Array(count)
    aboveClear[0] = 1
    for (let level = 1; level <= ground; level++) aboveClear[level] = aboveClear[level - 1] * (1 - fractions[level - 1])
    const massFactor = rayleighSpectralScale * paths.airColumnKgPerM2 / stockShortwaveStandardAirColumnKgPerM2
    const directRayleigh = -Math.expm1(massFactor * Math.log1p(-0.219 / (1 + 0.816 * zenithCosine)))
    const diffuseRayleigh = -Math.expm1(massFactor * Math.log1p(-0.144))
    const airMass = 35 / Math.sqrt(1 + 1224 * zenithCosine ** 2)
    /** Build the band-specific gas and cloud optics and add their flux contribution. */
    const solveBand = (band: 'visible' | 'near-infrared', gasPath: Float64Array, diffuseAirMass: number,
      irradianceFraction: number, albedo: number, absorption: (amount: number) => number) => {
      /** Convert the absorption fit to a transmission fraction for this irradiance band. */
      const gasTransmission = (amount: number) => 1 - absorption(amount) / irradianceFraction
      const beam = new Float64Array(count)
      for (let level = 1; level <= ground; level++) beam[level] = beam[level - 1] + (gasPath[level] - gasPath[level - 1])
        * (diffuseAirMass + (airMass - diffuseAirMass) * aboveClear[level - 1])
      const downGas = beam.map(gasTransmission)
      const upGas = gasPath.map(amount => gasTransmission(beam[ground] + diffuseAirMass * (gasPath[ground] - amount)))
      const layers = Array.from(depth, (opticalDepth, layer) => {
        const above = liquidCloudShortwaveTransfer(opticalDepth, zenithCosine, band, stockShortwaveCloudCoefficients, 25)
        const below = liquidCloudShortwaveTransfer(opticalDepth, 0.5, band, stockShortwaveCloudCoefficients, 25)
        const cover = fractions[layer]
        const clear = aboveClear[layer]
        let downReflectance = cover * (clear * above.reflectance + (1 - clear) * below.reflectance)
        let upReflectance = cover * below.reflectance
        const gasDown = downGas[layer + 1] / downGas[layer]
        const gasUp = upGas[layer] / upGas[layer + 1]
        if (band === 'visible') {
          if (layer === ground - 1) {
            downReflectance += directRayleigh * aboveClear[ground] + diffuseRayleigh * (1 - aboveClear[ground] - cover)
            upReflectance += diffuseRayleigh * (1 - cover)
          }
          return { fromAbove: { reflectance: downReflectance, transmittance: 1 - (1 - gasDown) * (1 - cover) - downReflectance },
            fromBelow: { reflectance: upReflectance, transmittance: 1 - (1 - gasUp) * (1 - cover) - upReflectance } }
        }
        const cloudDown = clear * above.transmittance + (1 - clear) * below.transmittance
        return { fromAbove: { reflectance: downReflectance, transmittance: gasDown * (1 - cover) + cloudDown * cover },
          fromBelow: { reflectance: upReflectance, transmittance: gasUp * (1 - cover) + below.transmittance * cover } }
      })
      addBand(layers, incomingShortwaveWPerM2 * irradianceFraction, albedo, upwardWPerM2, downwardWPerM2)
    }
    solveBand('visible', paths.solarOzoneCmStp.map(amount => amount * ozoneStandardDensityRatio), 1.9, visibleIrradianceFraction,
      visibleSurfaceAlbedo, amount => 0.02118 * amount / (1 + 0.042 * amount + 0.000323 * amount ** 2)
        + 1.082 * amount / (1 + 138.6 * amount) ** 0.805 + 0.0658 * amount / (1 + (103.6 * amount) ** 3))
    solveBand('near-infrared', paths.solarWaterCm, 1.66, 1 - visibleIrradianceFraction, nearInfraredSurfaceAlbedo,
      amount => 2.9 * amount / ((1 + 141.5 * amount) ** 0.635 + 5.925 * amount))
  }
  return stockShortwaveFluxes(upwardWPerM2, downwardWPerM2)
}

/** Recover shortwave heating and absorption from the resolved interface fluxes. */
export function stockShortwaveFluxes(upwardWPerM2: Float64Array, downwardWPerM2: Float64Array) {
  const ground = upwardWPerM2.length - 1
  const netDownwardWPerM2 = new Float64Array(ground + 1)
  const layerHeatingWPerM2 = new Float64Array(ground)
  netDownwardWPerM2[0] = downwardWPerM2[0] - upwardWPerM2[0]
  for (let layer = 0; layer < ground; layer++) {
    netDownwardWPerM2[layer + 1] = downwardWPerM2[layer + 1] - upwardWPerM2[layer + 1]
    layerHeatingWPerM2[layer] = netDownwardWPerM2[layer] - netDownwardWPerM2[layer + 1]
  }
  return { upwardWPerM2, downwardWPerM2, netDownwardWPerM2, layerHeatingWPerM2,
    surfaceHeatingWPerM2: netDownwardWPerM2[ground], absorbedAtTopWPerM2: netDownwardWPerM2[0] }
}

/** Check the incident radiation, spectral split and surface reflectance of a stock column. */
export function requireStockShortwaveForcing({ incomingShortwaveWPerM2, zenithCosine, visibleIrradianceFraction,
  visibleSurfaceAlbedo, nearInfraredSurfaceAlbedo, rayleighSpectralScale }: ShortwaveForcing) {
  if (!Number.isFinite(incomingShortwaveWPerM2)
    || !(incomingShortwaveWPerM2 >= 0 && Math.abs(zenithCosine) <= 1 && (incomingShortwaveWPerM2 === 0 || zenithCosine > 0))
    || !(visibleIrradianceFraction > 0 && visibleIrradianceFraction < 1) || !(rayleighSpectralScale >= 0 && Number.isFinite(rayleighSpectralScale))
    || !(visibleSurfaceAlbedo >= 0 && visibleSurfaceAlbedo <= 1 && nearInfraredSurfaceAlbedo >= 0 && nearInfraredSurfaceAlbedo <= 1)) {
    throw new RangeError('Invalid stock shortwave column')
  }
}
