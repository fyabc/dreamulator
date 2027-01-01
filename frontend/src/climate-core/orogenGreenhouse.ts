// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
/** Zero-forcing anchor for the reference longwave fit, independent of each world's CO₂ input. */
export const referenceCo2MoleFraction = 362e-6

/** Map CO₂ partial pressure to incremental longwave forcing for an Earth-like background atmosphere. */
export function co2RadiativeForcingWm2(pco2Bar: number, surfacePressureHpa: number): number {
  const moleFraction = pco2Bar / (surfacePressureHpa / 1000)
  if (!Number.isFinite(surfacePressureHpa) || surfacePressureHpa <= 0
      || !(moleFraction > 0 && moleFraction <= 1)) {
    throw new RangeError('CO₂ partial pressure must be positive and at most the total surface pressure')
  }
  // Myhre et al. (1998), doi:10.1029/98GL01908. Pressure is used to recover mole fraction.
  return 5.35 * Math.log(moleFraction / referenceCo2MoleFraction)
}
