const seaWaterDensityKgPerM3 = 1030
const seaWaterSpecificHeatJPerKgK = 4180

/** Compute the areal heat capacity of a seawater layer with the given depth. */
export function slabHeatCapacityJPerM2K(depthM: number) {
  return seaWaterDensityKgPerM3 * seaWaterSpecificHeatJPerKgK * depthM
}

/** Build a one-layer ocean heat reservoir with a fixed depth. */
export function createSlabOcean(depthM: number) {
  const heatCapacityJPerM2K = slabHeatCapacityJPerM2K(depthM)
  if (!(heatCapacityJPerM2K > 0 && Number.isFinite(heatCapacityJPerM2K))) {
    throw new RangeError('Slab ocean requires a positive finite depth and heat capacity')
  }
  return {
    heatCapacityJPerM2K,
    /** Update slab temperature with radiative heating minus the turbulent heat sent to the air. */
    step(temperatureK: number, radiativeHeatJPerM2: number, sensibleHeatToAirJPerM2: number, latentHeatToAirJPerM2: number) {
      const netHeatJPerM2 = radiativeHeatJPerM2 - sensibleHeatToAirJPerM2 - latentHeatToAirJPerM2
      const updatedTemperatureK = temperatureK + netHeatJPerM2 / heatCapacityJPerM2K
      if (!(temperatureK > 0 && updatedTemperatureK > 0 && Number.isFinite(temperatureK) && Number.isFinite(updatedTemperatureK))) {
        throw new RangeError('Nonphysical temperature or energy input in slab ocean')
      }
      const storedHeatJPerM2 = (updatedTemperatureK - temperatureK) * heatCapacityJPerM2K
      const storageRoundoffBoundJPerM2 = 4 * Number.EPSILON
        * (heatCapacityJPerM2K * Math.max(temperatureK, updatedTemperatureK) + Math.abs(netHeatJPerM2))
      return { temperatureK: updatedTemperatureK, netHeatJPerM2, storedHeatJPerM2, storageRoundoffBoundJPerM2 }
    },
  }
}
