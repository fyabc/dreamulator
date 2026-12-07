export interface RadiativeProfile {
  readonly interfacePressurePa: Float64Array
  readonly layerTemperatureK: Float64Array
  readonly waterVaporMassFraction: Float64Array
  readonly carbonDioxideMassFraction: number
  readonly ozoneMassFraction: Float64Array
  readonly gravityMPerS2: number
}

const referencePressurePa = 100_000
const standardGasMolesPerM3 = 101_325 / (8.31446261815324 * 273.15)
const co2KgPerMol = 0.0440095
const ozoneKgPerMol = 0.0479982

/** Integrate gas and air paths through a column for the shortwave and longwave solvers. */
export function radiativePaths(profile: RadiativeProfile) {
  const { interfacePressurePa, layerTemperatureK, waterVaporMassFraction, carbonDioxideMassFraction,
    ozoneMassFraction, gravityMPerS2 } = profile
  const size = interfacePressurePa.length
  if (size < 2 || [layerTemperatureK, waterVaporMassFraction, ozoneMassFraction].some(values => values.length !== size - 1)
    || !Number.isFinite(gravityMPerS2) || gravityMPerS2 <= 0
    || !(carbonDioxideMassFraction >= 0 && carbonDioxideMassFraction <= 1)) {
    throw new RangeError('Invalid radiative profile dimensions, gas composition or gravity')
  }
  const thermalWaterGPerCm2 = new Float64Array(size)
  const thermalCo2CmStp = new Float64Array(size)
  const thermalOzoneCmStp = new Float64Array(size)
  const solarWaterCm = new Float64Array(size)
  const solarOzoneCmStp = new Float64Array(size)
  for (let layer = 0; layer < size - 1; layer++) {
    const upper = interfacePressurePa[layer]
    const lower = interfacePressurePa[layer + 1]
    const temperature = layerTemperatureK[layer]
    const water = waterVaporMassFraction[layer]
    const ozone = ozoneMassFraction[layer]
    if (!(upper >= 0 && lower > upper && Number.isFinite(lower) && temperature > 0 && Number.isFinite(temperature)
      && water >= 0 && ozone >= 0 && (water + ozone + carbonDioxideMassFraction <= 1))) {
      throw new RangeError(`Invalid state of radiative layer ${layer}`)
    }
    const massKgPerM2 = (lower - upper) / gravityMPerS2
    const weightedMass = massKgPerM2 * ((upper + lower) / 2 / referencePressurePa)
    const thermalWater = 0.1 * water * weightedMass
    const thermalOzone = 100 * ozone * weightedMass / (ozoneKgPerMol * standardGasMolesPerM3)
    thermalWaterGPerCm2[layer + 1] = thermalWaterGPerCm2[layer] + thermalWater
    thermalCo2CmStp[layer + 1] = thermalCo2CmStp[layer] + 100 * carbonDioxideMassFraction * weightedMass
      / (co2KgPerMol * standardGasMolesPerM3)
    thermalOzoneCmStp[layer + 1] = thermalOzoneCmStp[layer] + thermalOzone
    solarWaterCm[layer + 1] = solarWaterCm[layer] + thermalWater * Math.sqrt(273 / temperature)
    solarOzoneCmStp[layer + 1] = solarOzoneCmStp[layer] + 100 * ozone * massKgPerM2 / (ozoneKgPerMol * standardGasMolesPerM3)
  }
  const paths = { thermalWaterGPerCm2, thermalCo2CmStp, thermalOzoneCmStp, solarWaterCm, solarOzoneCmStp }
  if (Object.values(paths).some(values => !Number.isFinite(values[size - 1]))) throw new RangeError('Nonfinite radiative path')
  return { ...paths, airColumnKgPerM2: interfacePressurePa[size - 1] / gravityMPerS2 }
}

export type RadiativePaths = ReturnType<typeof radiativePaths>
