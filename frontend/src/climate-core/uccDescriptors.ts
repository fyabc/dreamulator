export interface UccClassParts {
  profile?: string
  thermal: string
  supply: string | null
  isLand: boolean
  modifiers: number
  shape: string | null
  phase: string | null
}

export interface ClimateDescriptors {
  meanC: number
  minC: number
  maxC: number
  rangeC: number
  freezeThresholdC: number
  belowFraction: number
  rainMm: number
  aridity: { value: number; status: string }
  deficit: { value: number; status: string }
  concentration: number
}

const freezeThresholdC = 0
const hotDemandLimitC = 35
const seasonalityGate = 0.25

/** Use the thermal ladder shared by the UCC profiles. */
export function uccThermalBand(coldestC: number, hottestC: number) {
  return hottestC < 10 ? 'polar' : coldestC < -3 ? 'cold' : coldestC < 18 ? 'temperate' : 'tropical'
}

/** Map a valid supply-to-demand ratio onto the profile's wetness bands. */
export function uccSupplyBand(aridity: number, profile: string) {
  return aridity >= 1 ? 'humid' : aridity >= 0.5 ? 'transitional' :
    aridity >= 0.2 && profile !== 'ucc-v0' ? 'semi_arid' : 'arid'
}

/** Temperature-dependent part of the project's Hamon-1961 reference demand. */
export function hamonTemperatureFactor(temperatureC: number) {
  return Math.exp(17.27 * temperatureC / (temperatureC + 237.3)) / (temperatureC + 273.15)
}

/** Preserve the formal demand domain for the EPS annual description and the map. */
export function uccDemandInDomain(coldestC: number, hottestC: number, freezeC: number) {
  return hottestC >= freezeC && coldestC <= hotDemandLimitC
}

/** Describe one complete EPS year with the formal UCC metric definitions and v2 seasonality. */
export function describeUccYear(temperature: readonly number[], rain: readonly number[], days: readonly number[], isLand: boolean):
  { values: ClimateDescriptors; classification: UccClassParts } | null {
  if (temperature.length !== 12 || rain.length !== 12 || days.length !== 12
    || !temperature.every(Number.isFinite)
    || !rain.every(value => Number.isFinite(value) && value >= 0)
    || !days.every(value => Number.isFinite(value) && value > 0)) return null

  const totalDays = days.reduce((sum, value) => sum + value, 0)
  const rainMm = rain.reduce((sum, value) => sum + value, 0)
  const minC = Math.min(...temperature)
  const maxC = Math.max(...temperature)
  const rangeC = maxC - minC
  const inDomain = uccDemandInDomain(minC, maxC, freezeThresholdC)
  // The formal export declares a fixed reference day length of 12 hours.
  const demand = temperature.map((value, i) => inDomain
    ? 29.8 * 12 * 0.6108 * hamonTemperatureFactor(value) * days[i] : 0)
  const totalDemand = demand.reduce((sum, value) => sum + value, 0)
  const validDemand = inDomain && Number.isFinite(totalDemand) && totalDemand > 0
  const status = !inDomain || !Number.isFinite(totalDemand) ? 'out_of_domain' : validDemand ? 'valid' : 'not_applicable'

  let meanC = 0, belowFraction = 0, deficitMm = 0, concentration = 0
  let rainX = 0, rainY = 0, rain2X = 0, rain2Y = 0, demandX = 0, demandY = 0, elapsed = 0
  for (let i = 0; i < 12; i++) {
    const weight = days[i] / totalDays
    meanC += weight * temperature[i]
    if (temperature[i] < freezeThresholdC) belowFraction += weight
    const phase = 2 * Math.PI * (elapsed + days[i] / 2) / totalDays
    elapsed += days[i]
    const wet = rainMm > 0 ? rain[i] / rainMm : 0
    const dry = validDemand ? demand[i] / totalDemand : 0
    concentration += 0.5 * Math.abs(wet - weight)
    if (validDemand) deficitMm += Math.max(demand[i] - rain[i], 0)
    const cos = Math.cos(phase), sin = Math.sin(phase)
    rainX += wet * cos
    rainY += wet * sin
    rain2X += wet * Math.cos(2 * phase)
    rain2Y += wet * Math.sin(2 * phase)
    demandX += dry * cos
    demandY += dry * sin
  }
  const ratio = validDemand ? rainMm / totalDemand : NaN
  const deficit = validDemand ? deficitMm / totalDemand : NaN
  const rainAmplitude = Math.hypot(rainX, rainY)
  const shape = rainMm > 0 && concentration >= seasonalityGate
    ? Math.hypot(rain2X, rain2Y) > rainAmplitude + 1e-9 ? 'bimodal' : 'unimodal' : null
  let phase: string | null = null
  if (rainAmplitude >= seasonalityGate && Math.hypot(demandX, demandY) >= seasonalityGate) {
    const difference = Math.abs(Math.atan2(rainY, rainX) - Math.atan2(demandY, demandX)) / (2 * Math.PI)
    const wrapped = Math.min(difference, 1 - difference)
    phase = wrapped <= 1 / 12 ? 'in_phase' : wrapped >= 3 / 12 ? 'anti_phase' : null
  }
  return {
    values: { meanC, minC, maxC, rangeC, freezeThresholdC, belowFraction, rainMm,
      aridity: { value: ratio, status: status === 'not_applicable' && rainMm > 0 ? 'no_positive_demand' : status },
      deficit: { value: deficit, status }, concentration: rainMm > 0 ? concentration : NaN },
    classification: { profile: 'ucc-v2', thermal: uccThermalBand(minC, maxC),
      supply: isLand && validDemand ? uccSupplyBand(ratio, 'ucc-v2') : null, isLand,
      // EPS carries no declared environmental lapse rate for the highland modifier.
      modifiers: Number(rangeC >= 25) | (isLand && deficit >= 0.5 ? 2 : 0), shape, phase },
  }
}
