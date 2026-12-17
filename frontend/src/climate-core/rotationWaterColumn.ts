import { LATENT_HEAT_J_PER_KG, tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from '../eps/moistColumn.ts'
import { excessRain } from './orogenRainBudget.ts'
import { solveSphericalHeat, type SphericalAdvection, type SphericalFaceTransport } from './sphericalHeat.ts'

const condensationTimeS = 1.86 * 3600
const rainShape = 12.4
const dryRainFloor = excessRain(0, rainShape)
// Effective water-vapour scale height in the existing fast climate moisture budget.
const vapourDepthM = 2500
const dryGasConstant = 287

export interface RotationWaterAscent {
  readonly frequencyPerS: Float64Array
  readonly remainingVaporKgM2: Float64Array
  readonly transport?: SphericalAdvection
  readonly counterflow?: SphericalFaceTransport
}

/** Ocean evaporation falls with column water until it reaches its saturated-air value. */
export interface RotationWaterEvaporation {
  readonly dryWm2: Float64Array
  readonly saturatedWm2: Float64Array
  readonly sensitivityWm2PerKgM2: Float64Array
}

/** Transport column water conservatively and remove it where the column can condense. */
export function createRotationWaterColumn(rows: number, columns: number, pressurePa: number,
  angularHeatMixingPerS: number, area: Float64Array, linearCycleLimit?: number) {
  const size = area.length
  const zero = new Float64Array(size)
  const angularDiffusivity = condensationTimeS * angularHeatMixingPerS
  const airDensity = pressurePa / (dryGasConstant * 289)
  const ratio = dryGasConstant / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K
  const scaledWater = LATENT_HEAT_J_PER_KG / condensationTimeS

  return (evaporationWm2: Float64Array, nearSurfaceK: Float64Array, previous?: Float64Array,
    seconds?: number, guess?: Float64Array, saturationColumnKgM2?: Float64Array, ascent?: RotationWaterAscent,
    oceanEvaporation?: RotationWaterEvaporation) => {
    // Work in latent-energy flux units, so the heat and water solvers have
    // comparable numerical residuals. The saved water state is in kg/m².
    const storage = seconds === undefined ? 0 : condensationTimeS / seconds
    const saturation = saturationColumnKgM2
      ? saturationColumnKgM2.map(water => scaledWater * water)
      : nearSurfaceK.map(temp => scaledWater * airDensity * vapourDepthM
        * tetensSaturation(temp, pressurePa, ratio).specificHumidity)
    if (saturation.length !== size || saturation.some(value => !(value > 0 && Number.isFinite(value)))) {
      throw new RangeError('Invalid column saturation capacity')
    }
    if (ascent && (ascent.frequencyPerS.length !== size || ascent.remainingVaporKgM2.length !== size
      || ascent.frequencyPerS.some(value => !(value >= 0 && Number.isFinite(value)))
      || ascent.remainingVaporKgM2.some(value => !(value >= 0 && Number.isFinite(value))))) {
      throw new RangeError('Invalid column ascent')
    }
    if (oceanEvaporation && ([oceanEvaporation.dryWm2, oceanEvaporation.saturatedWm2, oceanEvaporation.sensitivityWm2PerKgM2]
      .some(field => field.length !== size || field.some(value => !(value >= 0 && Number.isFinite(value))))
      || oceanEvaporation.saturatedWm2.some((value, i) => value > oceanEvaporation.dryWm2[i]))) {
      throw new RangeError('Invalid ocean evaporation response')
    }
    const ascentRate = ascent?.frequencyPerS.map(value => condensationTimeS * value)
    const ascentThreshold = ascent?.remainingVaporKgM2.map(value => scaledWater * value)
    const advection = ascent?.transport && { ...ascent.transport,
      velocityScale: ascent.transport.velocityScale * condensationTimeS }
    const faceTransport = ascent?.counterflow && { ...ascent.counterflow, scale: ascent.counterflow.scale * condensationTimeS }
    const sensitivity = oceanEvaporation?.sensitivityWm2PerKgM2.map(value => value / scaledWater)
    const source = evaporationWm2.map((value, i) => value + storage * (previous?.[i] ?? 0) * scaledWater)
    const current = guess?.map(value => value * scaledWater) ?? saturation.map((value, i) => {
      const initialSource = source[i] + (oceanEvaporation?.dryWm2[i] ?? 0)
      return value * Math.max(0, Math.min(1.5, 1 + Math.log(initialSource / value + dryRainFloor) / rainShape))
    })
    const rhs = new Float64Array(size)
    const reaction = new Float64Array(size)

    for (let iteration = 0; iteration < 50; iteration++) {
      for (let i = 0; i < size; i++) {
        const humidity = current[i] / saturation[i]
        let derivative = rainShape * Math.exp(rainShape * (Math.min(humidity, 1.5) - 1))
        let condensation = saturation[i] * (excessRain(humidity, rainShape) - dryRainFloor)
        if (ascentRate && ascentThreshold && current[i] > ascentThreshold[i]) {
          derivative += ascentRate[i]
          condensation += ascentRate[i] * (current[i] - ascentThreshold[i])
        }
        rhs[i] = source[i] - condensation + derivative * current[i]
        reaction[i] = storage + derivative
        if (oceanEvaporation && sensitivity) {
          const dry = oceanEvaporation.dryWm2[i]
          const floor = oceanEvaporation.saturatedWm2[i]
          if (dry - sensitivity[i] * current[i] > floor) {
            rhs[i] += dry
            reaction[i] += sensitivity[i]
          } else {
            rhs[i] += floor
          }
        }
      }
      solveSphericalHeat({ real: rhs, imag: zero }, rows, columns, zero, reaction,
        angularDiffusivity, angularDiffusivity, 0,
        { initial: { real: current, imag: zero }, conservative: true, advection, faceTransport, cycleLimit: linearCycleLimit })
      let maxFluxChange = 0
      for (let i = 0; i < size; i++) {
        // Bound the Newton update where the precipitation rate increases rapidly.
        const change = Math.max(-0.2 * saturation[i], Math.min(0.2 * saturation[i], rhs[i] - current[i]))
        current[i] = Math.max(0, current[i] + change)
        maxFluxChange = Math.max(maxFluxChange, Math.abs(change))
      }
      if (maxFluxChange < 1e-4) break
      if (iteration === 49) throw new Error('Atmospheric water column did not converge')
    }
    const liftedCondensationWm2 = ascentRate && ascentThreshold && current.map((value, i) =>
      ascentRate[i] * Math.max(0, value - ascentThreshold[i]))
    const condensationWm2 = current.map((value, i) => saturation[i]
      * (excessRain(value / saturation[i], rainShape) - dryRainFloor) + (liftedCondensationWm2?.[i] ?? 0))
    const columnWaterKgM2 = current.map(value => value / scaledWater)
    const actualEvaporationWm2 = oceanEvaporation && sensitivity
      ? evaporationWm2.map((value, i) => value + Math.max(oceanEvaporation.saturatedWm2[i],
        oceanEvaporation.dryWm2[i] - sensitivity[i] * current[i])) : evaporationWm2
    let residualWm2 = 0
    for (let i = 0; i < size; i++) {
      const fullSource = source[i] + (actualEvaporationWm2[i] - evaporationWm2[i])
      residualWm2 += area[i] * (fullSource - condensationWm2[i] - storage * current[i])
    }
    if (!(Math.abs(residualWm2) < 1e-4)) throw new Error(`Unbalanced water column: ${residualWm2} W/m²`)
    return { columnWaterKgM2, condensationWm2, residualWm2, liftedCondensationWm2, evaporationWm2: actualEvaporationWm2 }
  }
}
