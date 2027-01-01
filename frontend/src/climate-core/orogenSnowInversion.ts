// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
const stefanBoltzmannWm2K4 = 5.670374419e-8
const dryAirGasConstantJkgK = 287.05
const dryAirHeatCapacityJkgK = 1004
const snowEmissivity = 0.99
// Effective grey absorption estimated from Concordia winter radiometry and the low-level air column.
const dryColumnAbsorptionM2Kg = 9.3e-5
const transferHeightM = 10
const snowRoughnessM = 1e-3
const neutralHeatTransfer = (0.4 / Math.log(transferHeightM / snowRoughnessM)) ** 2
const snowConductivityWmK = 0.25
const snowHeatCapacityJm3K = 300 * 2100

/** Approximate snow heat exchange for a rotation-scale temperature fluctuation. */
export function snowConductanceWm2K(rotationRadPerS: number): number {
  return Math.sqrt(snowConductivityWmK * snowHeatCapacityJm3K * rotationRadPerS / 2)
}

/** Estimate the near-snow inversion by balancing radiation with snow and air heat exchange. */
export function snowInversionC(
  airC: number, heightKm: number, elevationCoolingC: number, absorbedShortwaveWm2: number,
  windMs: number, seaLevelPressureHpa: number, gravityMs2: number, snowConductanceWm2K: number,
): number {
  const airK = airC + 273.15
  if (airK <= 0) return 0
  const layerMeanK = airK + elevationCoolingC / 2
  const pressurePa = seaLevelPressureHpa * 100
    * Math.exp(-gravityMs2 * heightKm * 1000 / (dryAirGasConstantJkgK * layerMeanK))
  const skyEmissivity = -Math.expm1(-dryColumnAbsorptionM2Kg * pressurePa / gravityMs2)
  const snowLongwave = snowEmissivity * stefanBoltzmannWm2K4
  const longwaveAtAirTemperatureWm2 = snowLongwave * airK ** 4
  const heatInputWm2 = skyEmissivity * longwaveAtAirTemperatureWm2 + Math.max(0, absorbedShortwaveWm2)
  if (heatInputWm2 >= longwaveAtAirTemperatureWm2) return 0

  const density = pressurePa / (dryAirGasConstantJkgK * airK)
  const neutralConductanceWm2K = density * dryAirHeatCapacityJkgK * neutralHeatTransfer * windMs
  const richardsonPerK = windMs > 0 ? gravityMs2 * transferHeightM / (airK * windMs ** 2) : 0
  const adiabaticDifferenceK = gravityMs2 * transferHeightM / dryAirHeatCapacityJkgK
  let lower = 0
  let upper = airK - (heatInputWm2 / snowLongwave) ** 0.25
  // The radiative-only temperature brackets the balance. Heat from the air and snow reduces the cooling.
  for (let step = 0; step < 11; step++) {
    const cooling = (lower + upper) / 2
    const richardson = richardsonPerK * (cooling + adiabaticDifferenceK)
    const turbulentConductanceWm2K = neutralConductanceWm2K
      / (1 + 15 * richardson * Math.sqrt(1 + 5 * richardson))
    const loss = snowLongwave * (airK - cooling) ** 4 - heatInputWm2
      - (snowConductanceWm2K + turbulentConductanceWm2K) * cooling
    if (loss > 0) lower = cooling
    else upper = cooling
  }
  return -(lower + upper) / 2
}
