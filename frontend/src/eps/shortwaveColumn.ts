import { addShortwaveLayers, liquidCloudOpticalDepth, liquidCloudShortwaveTransfer, mixCloudWithGas, mixCloudWithVapor,
  type LiquidCloudProfile, type ShortwaveLayer } from './cloudShortwave'
import type { RadiativePaths } from './radiativePaths'

const diffuseCloudZenithCosine = 0.5

export interface ShortwaveForcing {
  readonly incomingShortwaveWPerM2: number
  readonly zenithCosine: number
  readonly visibleIrradianceFraction: number
  readonly visibleSurfaceAlbedo: number
  readonly nearInfraredSurfaceAlbedo: number
  readonly rayleighSpectralScale: number
}

const referenceAirColumnKgPerM2 = 100_000 / 9.80665

/** Evaluate the fraction of visible-band irradiance left after ozone absorption. */
function ozoneTransmission(pathCmStp: number) {
  const visible = 0.02118 * pathCmStp / (1 + 0.042 * pathCmStp + 0.000323 * pathCmStp ** 2)
  const ultraviolet = 1.082 * pathCmStp / (1 + 138.6 * pathCmStp) ** 0.805
    + 0.0658 * pathCmStp / (1 + (103.6 * pathCmStp) ** 3)
  return Math.max(0, 1 - visible - ultraviolet)
}

/** Evaluate near-infrared gas transmission for the cumulative solar water path. */
function waterTransmission(pathCm: number, nearInfraredIrradianceFraction: number) {
  const totalSolarAbsorption = 2.9 * pathCm / ((1 + 141.5 * pathCm) ** 0.635 + 5.925 * pathCm)
  return totalSolarAbsorption < nearInfraredIrradianceFraction
    ? 1 - totalSolarAbsorption / nearInfraredIrradianceFraction : 0
}

/** Add clear-sky absorption and surface reflection for one shortwave band. */
function addBand(upward: Float64Array, downward: Float64Array, incident: number, albedo: number,
  gasPath: Float64Array, directAirMass: number, diffuseAirMass: number, transmit: (path: number) => number,
  directRayleigh = 1, diffuseRayleigh = 1) {
  if (incident === 0) return
  const ground = gasPath.length - 1
  const directPathToSurface = directAirMass * gasPath[ground]
  const gasAtGround = transmit(directPathToSurface)
  const downToScreen = incident * gasAtGround
  const reflectionDenominator = (1 - albedo) + albedo * diffuseRayleigh
  const downwardAtSurface = reflectionDenominator > 0 ? downToScreen * (directRayleigh / reflectionDenominator) : 0
  const upwardAtSurface = albedo * downwardAtSurface
  const upwardFromScreen = downToScreen * (1 - directRayleigh) + diffuseRayleigh * upwardAtSurface
  downward[ground] += downwardAtSurface
  upward[ground] += upwardAtSurface
  for (let level = 0; level < ground; level++) {
    downward[level] += incident * transmit(directAirMass * gasPath[level])
    const returnPath = directPathToSurface + diffuseAirMass * (gasPath[ground] - gasPath[level])
    upward[level] += gasAtGround === 0 ? 0 : upwardFromScreen * (transmit(returnPath) / gasAtGround)
  }
}

/** Add gas absorption, cloud transfer and surface reflection for one shortwave band. */
function addCloudyBand(upward: Float64Array, downward: Float64Array, incident: number, albedo: number,
  gasPath: Float64Array, directAirMass: number, diffuseAirMass: number, transmit: (path: number) => number,
  opticalDepth: Float64Array, cloud: LiquidCloudProfile, zenithCosine: number, band: 'visible' | 'near-infrared',
  directRayleigh = 1, diffuseRayleigh = 1) {
  if (incident === 0) return
  const ground = gasPath.length - 1
  const nearInfrared = band === 'near-infrared'
  const cloudCoverAbove = new Float64Array(ground + 1)
  const gasDown = new Float64Array(ground + 1)
  gasDown[0] = transmit(0)
  let downwardPath = 0
  for (let level = 0; level < ground; level++) {
    const above = cloudCoverAbove[level]
    const airMass = nearInfrared ? directAirMass + above * (diffuseAirMass - directAirMass) : directAirMass
    downwardPath += airMass * (gasPath[level + 1] - gasPath[level])
    gasDown[level + 1] = transmit(downwardPath)
    cloudCoverAbove[level + 1] = above + (1 - above) * cloud.layerCloudFraction[level]
  }
  const gasUp = gasPath.map(path => transmit(downwardPath + diffuseAirMass * (gasPath[ground] - path)))
  const layers: ShortwaveLayer[] = Array.from(opticalDepth, (depth, level) => {
    const downTransmission = gasDown[level] > 0 ? gasDown[level + 1] / gasDown[level] : 0
    const upTransmission = gasUp[level + 1] > 0 ? gasUp[level] / gasUp[level + 1] : 0
    const fraction = cloud.layerCloudFraction[level]
    const direct = liquidCloudShortwaveTransfer(depth, zenithCosine, band, cloud.albedoFit)
    const diffuse = liquidCloudShortwaveTransfer(depth, diffuseCloudZenithCosine, band, cloud.albedoFit)
    const overlyingCloudCover = cloudCoverAbove[level]
    const mixedDownward = {
      reflectance: direct.reflectance + overlyingCloudCover * (diffuse.reflectance - direct.reflectance),
      transmittance: direct.transmittance + overlyingCloudCover * (diffuse.transmittance - direct.transmittance),
    }
    if (nearInfrared) return {
      fromAbove: mixCloudWithVapor(mixedDownward, fraction, downTransmission),
      fromBelow: mixCloudWithVapor(diffuse, fraction, upTransmission),
    }
    const reflectedGas = Math.sqrt(downTransmission * upTransmission)
    return {
      fromAbove: mixCloudWithGas(mixedDownward, fraction, downTransmission, reflectedGas),
      fromBelow: mixCloudWithGas(diffuse, fraction, upTransmission, reflectedGas),
    }
  })
  layers.push({ fromAbove: { reflectance: 1 - directRayleigh, transmittance: directRayleigh },
    fromBelow: { reflectance: 1 - diffuseRayleigh, transmittance: diffuseRayleigh } })
  const flux = addShortwaveLayers(layers, albedo, incident)
  for (let level = 0; level <= ground; level++) {
    const sampledLevel = level === ground ? ground + 1 : level
    downward[level] += flux.downward[sampledLevel]
    upward[level] += flux.upward[sampledLevel]
  }
}

/** Compute shortwave fluxes, surface absorption and layer heating for the full column. */
export function solveShortwaveColumn(paths: RadiativePaths, input: ShortwaveForcing, cloud?: LiquidCloudProfile) {
  const { incomingShortwaveWPerM2, zenithCosine, visibleIrradianceFraction,
    visibleSurfaceAlbedo, nearInfraredSurfaceAlbedo, rayleighSpectralScale } = input
  if (![incomingShortwaveWPerM2, zenithCosine, rayleighSpectralScale].every(Number.isFinite)
    || incomingShortwaveWPerM2 < 0 || Math.abs(zenithCosine) > 1 || rayleighSpectralScale < 0
    || ![visibleIrradianceFraction, visibleSurfaceAlbedo, nearInfraredSurfaceAlbedo].every(value => value >= 0 && value <= 1)
    || (zenithCosine <= 0 && incomingShortwaveWPerM2 > 0)) {
    throw new RangeError('Invalid incident flux, zenith angle, spectrum, albedo or Rayleigh factor')
  }
  const downwardWPerM2 = new Float64Array(paths.solarWaterCm.length)
  const upwardWPerM2 = new Float64Array(downwardWPerM2.length)
  const ground = downwardWPerM2.length - 1
  const opticalDepth = cloud && liquidCloudOpticalDepth(cloud, ground)
  if (incomingShortwaveWPerM2 > 0) {
    const directAirMass = 35 / Math.sqrt(1 + 1224 * zenithCosine ** 2)
    const rayleighColumnMassScale = rayleighSpectralScale * (paths.airColumnKgPerM2 / referenceAirColumnKgPerM2)
    const directRayleigh = (1 - 0.219 / (1 + 0.816 * zenithCosine)) ** rayleighColumnMassScale
    const diffuseRayleigh = 0.856 ** rayleighColumnMassScale
    const visibleIncident = incomingShortwaveWPerM2 * visibleIrradianceFraction
    const nearInfraredIrradianceFraction = 1 - visibleIrradianceFraction
    const nearInfraredIncident = incomingShortwaveWPerM2 * nearInfraredIrradianceFraction
    /** Evaluate water-vapor transmission using this column's near-infrared irradiance fraction. */
    const transmitWater = (pathCm: number) => waterTransmission(pathCm, nearInfraredIrradianceFraction)
    if (cloud && opticalDepth?.some(depth => depth > 0)) {
      addCloudyBand(upwardWPerM2, downwardWPerM2, visibleIncident, visibleSurfaceAlbedo, paths.solarOzoneCmStp,
        directAirMass, 1.9, ozoneTransmission, opticalDepth, cloud, zenithCosine, 'visible', directRayleigh, diffuseRayleigh)
      addCloudyBand(upwardWPerM2, downwardWPerM2, nearInfraredIncident, nearInfraredSurfaceAlbedo, paths.solarWaterCm,
        directAirMass, 1.66, transmitWater, opticalDepth, cloud, zenithCosine, 'near-infrared')
    } else {
      addBand(upwardWPerM2, downwardWPerM2, visibleIncident, visibleSurfaceAlbedo,
        paths.solarOzoneCmStp, directAirMass, 1.9, ozoneTransmission, directRayleigh, diffuseRayleigh)
      addBand(upwardWPerM2, downwardWPerM2, nearInfraredIncident, nearInfraredSurfaceAlbedo,
        paths.solarWaterCm, directAirMass, 1.66, transmitWater)
    }
  }
  const netDownwardWPerM2 = downwardWPerM2.map((downward, level) => downward - upwardWPerM2[level])
  const layerHeatingWPerM2 = netDownwardWPerM2.slice(0, ground).map((downward, layer) => downward - netDownwardWPerM2[layer + 1])
  return {
    upwardWPerM2, downwardWPerM2, netDownwardWPerM2, layerHeatingWPerM2,
    surfaceHeatingWPerM2: netDownwardWPerM2[ground], absorbedAtTopWPerM2: netDownwardWPerM2[0],
  }
}
