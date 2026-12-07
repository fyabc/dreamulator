import type { RadiativePaths } from './radiativePaths'

const waterBranchJoinGPerCm2 = 0.01
/** Evaluate the water-vapor line fit on the optically thin branch. */
const thinWaterLineFit = (water: number) => 0.846 * (water + 3.59e-5) ** 0.243 - 0.069
const waterFitAtZero = thinWaterLineFit(0)
const waterAbsorptionAtJoin = thinWaterLineFit(waterBranchJoinGPerCm2) - waterFitAtZero
const carbonDioxideJoinCmStp = 1
/** Evaluate CO₂ band absorption for a short standard-pressure path. */
const carbonDioxideLowPathFit = (pathCmStp: number) => 0.0676 * (pathCmStp + 0.01022) ** 0.421
const carbonDioxideDryOffset = carbonDioxideLowPathFit(0)
const carbonDioxideAbsorptionAtJoin = carbonDioxideLowPathFit(carbonDioxideJoinCmStp) - carbonDioxideDryOffset
const overlapWetJoinGPerCm2 = 2
const overlapWeakOpacityCm2PerG = 0.13517
const overlapOpacityGapCm2PerG = 0.85010
const overlapStrongShareAtJoin = 0.15946
/** Bound a transmission or absorption coefficient to the physical interval from zero to one. */
const unitInterval = (value: number) => Math.max(0, Math.min(1, value))

/** Evaluate the joined short-path and long-path fits for the CO₂ absorption band. */
function carbonDioxideLineAbsorption(pathCmStp: number) {
  return pathCmStp <= carbonDioxideJoinCmStp
    ? carbonDioxideLowPathFit(pathCmStp) - carbonDioxideDryOffset
    : carbonDioxideAbsorptionAtJoin + 0.0546 * Math.log10(pathCmStp / carbonDioxideJoinCmStp)
}

/** Evaluate water-vapor transmission in the part of the spectrum shared with CO₂. */
function waterTransmissionInCarbonBand(pathGPerCm2: number) {
  const firstSegment = Math.min(pathGPerCm2, overlapWetJoinGPerCm2)
  const transmitted = 1 - 0.832 * ((firstSegment + 0.0286) ** 0.26 - 0.0286 ** 0.26)
  const wetExtension = pathGPerCm2 - firstSegment
  const weakerTransmission = Math.exp(-overlapWeakOpacityCm2PerG * wetExtension)
  const strongerLoss = -Math.expm1(-overlapOpacityGapCm2PerG * wetExtension)
  return transmitted * weakerTransmission * (1 - overlapStrongShareAtJoin * strongerLoss)
}

/** Build the clear-sky longwave transmission between every pair of column interfaces. */
export function clearSkyLongwaveTransmission(paths: RadiativePaths, waterContinuumPerGPerCm2: number) {
  if (!Number.isFinite(waterContinuumPerGPerCm2) || waterContinuumPerGPerCm2 < 0) {
    throw new RangeError('Invalid water-vapor continuum coefficient')
  }
  const { thermalWaterGPerCm2, thermalCo2CmStp, thermalOzoneCmStp } = paths
  const size = thermalWaterGPerCm2.length
  const result = new Float64Array(size ** 2)
  for (let upper = 0; upper < size; upper++) {
    result[upper * size + upper] = 1
    for (let lower = upper + 1; lower < size; lower++) {
      const water = thermalWaterGPerCm2[lower] - thermalWaterGPerCm2[upper]
      const co2 = thermalCo2CmStp[lower] - thermalCo2CmStp[upper]
      const ozone = thermalOzoneCmStp[lower] - thermalOzoneCmStp[upper]
      const waterLines = water <= waterBranchJoinGPerCm2
        ? thinWaterLineFit(water) - waterFitAtZero
        : waterAbsorptionAtJoin + 0.240 * Math.log10((water + 0.010) / (waterBranchJoinGPerCm2 + 0.010))
      const co2Lines = carbonDioxideLineAbsorption(co2)
      const ozoneLines = 0.0122 * Math.log10(ozone + 6.5e-4) + 0.0385
      const waterWindowAt15Microns = waterTransmissionInCarbonBand(water)
      const waterContinuumAbsorption = -Math.expm1(-waterContinuumPerGPerCm2 * water)
      const waterAndCo2Absorption = unitInterval(waterLines) + unitInterval(co2Lines) * waterWindowAt15Microns
        + waterContinuumAbsorption
      result[upper * size + lower] = (1 - unitInterval(waterAndCo2Absorption)) * (1 - unitInterval(ozoneLines))
    }
  }
  return result
}
