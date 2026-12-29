import properties from '../../../src/dreamulator/atmospheric_gases.json' with { type: 'json' }

export type Composition = Record<string, number>
export type Mixture = { pressurePa: number; gases: Composition }
export const species = Object.keys(properties)
export const gasId = (gas: string) => 'planet.' + gas.toLowerCase() + '_mole_fraction'
export const gasIds = new Map(species.filter(gas => gas !== 'N2').map(gas => [gasId(gas), gas]))
export const pressureId = 'planet.surface_pressure_atm'
export const significant = (v: number) => Number(v.toPrecision(14))
const tolerance = 1e-12
const sum = (gases: Composition) => Object.values(gases).reduce((a, b) => a + b, 0)
export const closed = (gases: Composition) => Object.values(gases).every(v => v >= 0 && v <= 1)
  && Math.abs(sum(gases) - 1) <= tolerance

/** All writes are evaluated together. N2 is implicit only where it is already a constituent. */
export function applyGasChanges(base: Composition, changes: Record<string, number | null>) {
  const gases = { ...base }
  for (const [id, gas] of gasIds) {
    if (changes[id] !== undefined) gases[gas] = changes[id] ?? NaN
  }
  if ('N2' in gases) {
    gases.N2 = 0
    const rest = 1 - sum(gases)
    gases.N2 = rest >= -tolerance ? Math.max(0, Number(rest.toFixed(15))) : rest
  }
  return gases
}

export function gasChanges(before: Composition, after: Composition) {
  const values: Composition = {}
  for (const [id, gas] of gasIds) {
    const value = after[gas]
    if (value === undefined || (before[gas] === undefined && !value && gas !== 'CO2')) continue
    if (before[gas] === undefined || Math.abs(value - before[gas]) > Number.EPSILON * 8 * value) values[id] = value
  }
  return values
}

/** A fixed pressure edit borrows from a selected gas or from the unlocked pool. */
export function setFraction(input: Mixture, gas: string, value: number, balance: string, locked: Set<string>): Mixture | null {
  if (locked.has(gas) || !(value >= 0 && value <= 1)) return null
  const gases = { ...input.gases, [gas]: value }
  const eligible = Object.keys(gases).filter(key => key !== gas && !locked.has(key) && species.includes(key))
  const pool = eligible.includes(balance) ? [balance] : eligible
  const total = pool.reduce((n, key) => n + gases[key], 0)
  const remaining = total + (1 - sum(gases))
  if (remaining < -tolerance || (!total && pool.length !== 1 && Math.abs(remaining) > tolerance)) return null
  for (const key of pool) {
    gases[key] = Math.max(0, significant(remaining * (total ? gases[key] / total : 1)))
  }
  return closed(gases) ? { ...input, gases } : null
}

/** Only the chosen partial pressure moves. All fractions use the new total. */
export function setPartial(input: Mixture, gas: string, pascals: number): Mixture | null {
  if (!Number.isFinite(pascals) || pascals < 0 || !closed(input.gases)) return null
  const partials: Composition = { ...input.gases, [gas]: 0 }
  for (const key of Object.keys(partials)) partials[key] *= input.pressurePa
  partials[gas] = pascals
  const pressurePa = sum(partials)
  if (!(pressurePa > 0 && Number.isFinite(pressurePa))) return null
  for (const key of Object.keys(partials)) partials[key] = significant(partials[key] / pressurePa)
  return { gases: partials, pressurePa: significant(pressurePa) }
}

/** Ideal dry mixture at 298.15 K. Cp is a room-temperature approximation, not a spectral model. */
export function dryProperties(gases: Composition) {
  if (!closed(gases)) return null
  let molarMass = 0
  let molarHeat = 0
  for (const [gas, fraction] of Object.entries(gases)) {
    if (!fraction) continue
    if (!species.includes(gas)) return null
    const property = properties[gas as keyof typeof properties]
    molarMass += property.molarMassGPerMol * fraction
    molarHeat += property.cpJPerMolK * fraction
  }
  return { molarMass, gasConstantJPerKgK: 8314.46261815324 / molarMass,
    specificHeatJPerKgK: 1000 * molarHeat / molarMass,
    carbonDioxideMassFraction: (gases.CO2 ?? 0) * properties.CO2.molarMassGPerMol / molarMass }
}
