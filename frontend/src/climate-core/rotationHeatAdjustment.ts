const specificHeat = 1004
const gasConstant = 287.05
const stefanBoltzmann = 5.670374419e-8

/** Dry gravity-wave scale used in the bulk atmosphere's adjustment time. */
export function rotationGravityWaveSpeedMs(absorbedShortwaveWm2: number) {
  const equilibriumK = (absorbedShortwaveWm2 / stefanBoltzmann) ** .25
  return gasConstant * Math.sqrt(equilibriumK / specificHeat)
}

/** Approximate gravity-wave adjustment of the bulk air temperature on a slowly rotating sphere. */
export function createWaveAdjustment(
  area: Float64Array, absorbed: Float64Array, zenith: Float64Array,
  pressurePa: number[], gravityMs2: number, radiusM: number,
) {
  const globalShortwave = absorbed.reduce((mean, value, i) => mean + area[i] * value, 0)
  // Gravity-wave speed in the dry radiative scaling of Koll (2022).
  const waveMs = rotationGravityWaveSpeedMs(globalShortwave)
  const timeS = Math.PI * radiusM / (2 * waveMs)
  const coefficient = Float64Array.from(pressurePa, p => p * specificHeat / (gravityMs2 * timeS))
  const weight = area.map((value, i) => value * coefficient[i])
  const sumWeight = weight.reduce((sum, value) => sum + value, 0)
  const denominator = area.slice()
  const nightArea = area.reduce((sum, value, i) => sum + (zenith[i] <= 0 ? value : 0), 0)

  function solve(_surfaceK: Float64Array, rhs: Float64Array, damping: Float64Array) {
    let numerator = 0
    let effectiveWeight = 0
    for (let i = 0; i < weight.length; i++) {
      denominator[i] = damping[i] + coefficient[i]
      numerator += weight[i] * rhs[i] / denominator[i]
      effectiveWeight += weight[i] * damping[i] / denominator[i]
    }
    const mean = numerator / effectiveWeight
    for (let i = 0; i < weight.length; i++) rhs[i] = (rhs[i] + coefficient[i] * mean) / denominator[i]
  }

  function summarize(_surfaceK: Float64Array, airK: Float64Array) {
    const mean = airK.reduce((sum, value, i) => sum + value * weight[i], 0) / sumWeight
    const convergence = airK.map((value, i) => coefficient[i] * (mean - value))
    const night = convergence.reduce((sum, value, i) => sum + (zenith[i] <= 0 ? value * area[i] : 0), 0)
    return { convergence, waveMs, waveCrossingHours: timeS / 3600, terminatorDryWm2: night / nightArea }
  }

  return { solve, summarize, coefficient }
}
