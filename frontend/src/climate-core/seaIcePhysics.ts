export const seaIceDensityKgPerM3 = 920
export const iceFusionHeatJPerM3 = 328_000 * seaIceDensityKgPerM3

export const seaIceSpreadThicknessM = 0.5
export const seaIceThicknessLimitM = 9
export const referenceMixedLayerHeatCapacityJm2K = 1025 * 3990 * 50

/** Spread newly formed ice over open water and reduce area as the existing ice melts. */
export function advanceSeaIceCoverage(before: number, oldThicknessM: number, thicknessM: number) {
  if (thicknessM === 0) return 0
  const changeM = thicknessM - oldThicknessM
  return changeM >= 0 ? Math.min(1, before + (1 - before) * changeM / seaIceSpreadThicknessM)
    : Math.max(0, before + before * changeM / (2 * oldThicknessM))
}
