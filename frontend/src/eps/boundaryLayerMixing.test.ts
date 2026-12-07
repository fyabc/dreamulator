import { describe, expect, it } from 'vitest'
import { mixBoundaryLayerColumn, turbulentMomentumDiffusivityM2PerS, turbulentScalarDiffusivityM2PerS } from './boundaryLayerMixing'

const constants = { gravityMPerS2: 9.80665, gasConstantJPerKgK: 287, specificHeatJPerKgK: 1004, referencePressurePa: 100_000 }
const surface = { surfacePressurePa: 100_000, windSpeedMPerS: 12 }
const column = [
  { pressurePa: 85_000, temperatureK: 280, dryAirMassKgPerM2: 871, mixingRatioKgPerKg: 0.002 },
  { pressurePa: 95_000, temperatureK: 303, dryAirMassKgPerM2: 1060, mixingRatioKgPerKg: 0.017 },
]
/** Calculate the fixture's pressure factor for potential temperature. */
const exner = (pressurePa: number) => (pressurePa / constants.referencePressurePa) ** (constants.gasConstantJPerKgK / constants.specificHeatJPerKgK)

describe('closed vertical momentum diffusion', () => {
  const winds = [{ eastMPerS: 8, northMPerS: -2 }, { eastMPerS: -1, northMPerS: 5 }]

  it('uses the distinct momentum length and a minimum shear only in the momentum coefficient', () => {
    const lengthM = 1 / (1 / 400 + 1 / 160)
    const neutral = turbulentMomentumDiffusivityM2PerS(500, 1000, 3, 0)
    expect(neutral).toBeCloseTo(lengthM ** 2 * 3 / 1000, 12)
    expect(neutral).toBeLessThan(turbulentScalarDiffusivityM2PerS(500, 1000, 3, 0))
    expect(turbulentMomentumDiffusivityM2PerS(500, 1000, 3, 30)).toBeLessThan(neutral)
    const stabilityFactor = 1 / (1 + 10 * 30 / Math.sqrt(1 + 5 * 30))
    expect(turbulentMomentumDiffusivityM2PerS(500, 1000, 0, 30)).toBeCloseTo(lengthM ** 2 * stabilityFactor / 1000, 13)
    for (const buoyancy of [-100, 0, 30]) {
      expect(turbulentMomentumDiffusivityM2PerS(500, 1000, 0, buoyancy))
        .toBe(turbulentMomentumDiffusivityM2PerS(500, 1000, 1, buoyancy))
    }
    expect(turbulentScalarDiffusivityM2PerS(500, 1000, 0, 30)).toBe(0)
  })

  it('matches the two-layer implicit wind solution and returns both losses as heat', () => {
    const neutral = column.map(layer => ({ ...layer, mixingRatioKgPerKg: 0, temperatureK: 300 * exner(layer.pressurePa) }))
    const [upper, lower] = neutral
    const { gravityMPerS2, gasConstantJPerKgK } = constants
    const stepS = 900
    const actual = mixBoundaryLayerColumn(neutral, surface, stepS, constants, winds, 'scalars-and-momentum')
    const momentum = actual.momentum!
    const meanTemperatureK = (upper.temperatureK + lower.temperatureK) / 2
    const spacingM = gasConstantJPerKgK * meanTemperatureK / gravityMPerS2 * Math.log(lower.pressurePa / upper.pressurePa)
    const heightM = gasConstantJPerKgK * lower.temperatureK / gravityMPerS2 * Math.log(surface.surfacePressurePa / lower.pressurePa)
    const mixingLengthM = 1 / (1 / (0.4 * (heightM + spacingM / 2)) + 1 / 160)
    const massTransfer = stepS * (upper.pressurePa + lower.pressurePa) / (2 * gasConstantJPerKgK * meanTemperatureK)
      * mixingLengthM ** 2 * Math.hypot(9, -7) / spacingM ** 2
    const weight = 1 / (1 + massTransfer * (1 / upper.dryAirMassKgPerM2 + 1 / lower.dryAirMassKgPerM2))
    expect(momentum.eastMPerS[0] - momentum.eastMPerS[1]).toBeCloseTo(9 * weight, 12)
    expect(momentum.northMPerS[0] - momentum.northMPerS[1]).toBeCloseTo(-7 * weight, 12)
    for (const component of ['eastMPerS', 'northMPerS'] as const) {
      expect(upper.dryAirMassKgPerM2 * momentum[component][0] + lower.dryAirMassKgPerM2 * momentum[component][1])
        .toBeCloseTo(upper.dryAirMassKgPerM2 * winds[0][component] + lower.dryAirMassKgPerM2 * winds[1][component], 10)
    }
    expect(momentum.shearHeatJPerM2).toBeCloseTo(massTransfer * (9 ** 2 + 7 ** 2) * weight ** 2, 10)
    expect(momentum.timeDiscretizationHeatJPerM2).toBeGreaterThan(0)
    expect(momentum.kineticLossJPerM2).toBeCloseTo(momentum.shearHeatJPerM2 + momentum.timeDiscretizationHeatJPerM2, 10)
    expect(momentum.layerHeatJPerM2[0] + momentum.layerHeatJPerM2[1]).toBeCloseTo(momentum.kineticLossJPerM2, 10)
    expect(actual.layers).toEqual(mixBoundaryLayerColumn(neutral, surface, stepS, constants, winds).layers)
  })

  it('does not heat a column with uniform wind, a zero step or no adjacent layer', () => {
    for (const [layers, profile, stepS] of [
      [column, [winds[0], winds[0]], 900], [column, winds, 0], [column.slice(0, 1), winds.slice(0, 1), 900],
    ] as const) {
      const momentum = mixBoundaryLayerColumn(layers, surface, stepS, constants, profile, 'scalars-and-momentum').momentum!
      expect(Array.from(momentum.eastMPerS)).toEqual(profile.map(wind => wind.eastMPerS))
      expect(Array.from(momentum.northMPerS)).toEqual(profile.map(wind => wind.northMPerS))
      expect(Array.from(momentum.layerHeatJPerM2)).toEqual(profile.map(() => 0))
      expect(momentum.kineticLossJPerM2).toBe(0)
    }
    expect(() => mixBoundaryLayerColumn(column, surface, 900, constants, undefined, 'scalars-and-momentum')).toThrow(/requires the wind/)
  })
})

describe('closed boundary-layer mixing', () => {
  it('uses the neutral shear limit and reduces diffusion in stably stratified air', () => {
    const heightM = 500, spacingM = 1000, windContrastMPerS = 3
    const mixingLengthM = 1 / (1 / 400 + 1 / (160 * Math.sqrt(7.5)))
    const neutral = turbulentScalarDiffusivityM2PerS(heightM, spacingM, windContrastMPerS, 0)
    expect(neutral).toBeCloseTo(mixingLengthM ** 2 * windContrastMPerS / spacingM, 12)
    for (const richardson of [0.01, 1, 10, 100]) {
      const stable = turbulentScalarDiffusivityM2PerS(heightM, spacingM, windContrastMPerS, richardson * windContrastMPerS ** 2)
      expect(stable / neutral).toBeCloseTo(1 / (1 + 15 * richardson * Math.sqrt(1 + 5 * richardson)), 14)
    }
    expect(turbulentScalarDiffusivityM2PerS(heightM, spacingM, 0, 30)).toBe(0)
  })

  it('mixes an unstable resting column continuously and conserves its water and heat', () => {
    const calm = { ...surface, windSpeedMPerS: 0 }
    const winds = column.map(() => ({ eastMPerS: 0, northMPerS: 0 }))
    const noShear = turbulentScalarDiffusivityM2PerS(500, 1000, 0, -100)
    expect(noShear).toBeGreaterThan(0)
    expect(turbulentScalarDiffusivityM2PerS(500, 1000, 1e-8, -100)).toBeCloseTo(noShear, 3)
    const implicit = mixBoundaryLayerColumn(column, calm, 900, constants, winds)
    /** Sum the water-vapor mass per unit area over the test column. */
    const vapor = (layers: typeof column) => layers.reduce((sum, layer) => sum + layer.dryAirMassKgPerM2 * layer.mixingRatioKgPerKg, 0)
    /** Sum the test column's mass-weighted temperature for the sensible-energy check. */
    const sensible = (layers: typeof column) => layers.reduce((sum, layer) => sum + layer.dryAirMassKgPerM2 * layer.temperatureK, 0)
    expect(implicit.layers[0].mixingRatioKgPerKg).toBeGreaterThan(column[0].mixingRatioKgPerKg)
    expect(vapor([...implicit.layers])).toBeCloseTo(vapor(column), 12)
    expect(sensible([...implicit.layers])).toBeCloseTo(sensible(column), 8)
  })

  it('agrees with the independent two-layer backward Euler contrast for heat and vapor', () => {
    const stepS = 900
    const { gravityMPerS2, gasConstantJPerKgK } = constants
    const [upper, lower] = column
    const upperExner = exner(upper.pressurePa)
    const lowerExner = exner(lower.pressurePa)
    const meanTemperatureK = 291.5
    const layerDepthM = gasConstantJPerKgK * meanTemperatureK / gravityMPerS2 * Math.log(95 / 85)
    const bottomHeightM = gasConstantJPerKgK * lower.temperatureK / gravityMPerS2 * Math.log(100 / 95)
    const exchange = stepS * 90_000 / (gasConstantJPerKgK * meanTemperatureK) * 0.0044 * surface.windSpeedMPerS * bottomHeightM / layerDepthM
    const [mixedUpper, mixedLower] = mixBoundaryLayerColumn(column, surface, stepS, constants).layers
    const initialVaporContrast = lower.mixingRatioKgPerKg - upper.mixingRatioKgPerKg
    const initialThetaContrast = lower.temperatureK / lowerExner - upper.temperatureK / upperExner
    expect(mixedLower.mixingRatioKgPerKg - mixedUpper.mixingRatioKgPerKg).toBeCloseTo(initialVaporContrast
      / (1 + exchange * (1 / upper.dryAirMassKgPerM2 + 1 / lower.dryAirMassKgPerM2)), 15)
    expect(mixedLower.temperatureK / lowerExner - mixedUpper.temperatureK / upperExner).toBeCloseTo(initialThetaContrast
      / (1 + exchange * exner(90_000) * (1 / (upper.dryAirMassKgPerM2 * upperExner) + 1 / (lower.dryAirMassKgPerM2 * lowerExner))), 11)
  })

  it.each([900, 1e8])('redistributes without changing column inventory or creating extrema in a %s s step', stepS => {
    const layers = [{ ...column[0], pressurePa: 75_000, temperatureK: 279, mixingRatioKgPerKg: 0 }, ...column]
    const mixed = mixBoundaryLayerColumn(layers, surface, stepS, constants)
    /** Compute a mass-weighted column total for the selected field. */
    const sum = (items: typeof layers, field: 'temperatureK' | 'mixingRatioKgPerKg') =>
      items.reduce((total, layer) => total + layer.dryAirMassKgPerM2 * layer[field], 0)
    expect(sum([...mixed.layers], 'temperatureK') / sum(layers, 'temperatureK') - 1).toBeCloseTo(0, 14)
    expect(sum([...mixed.layers], 'mixingRatioKgPerKg') / sum(layers, 'mixingRatioKgPerKg') - 1).toBeCloseTo(0, 14)
    const theta = layers.map(layer => layer.temperatureK / exner(layer.pressurePa))
    for (const [index, layer] of mixed.layers.entries()) {
      expect(layer.dryAirMassKgPerM2).toBe(layers[index].dryAirMassKgPerM2)
      expect(layer.pressurePa).toBe(layers[index].pressurePa)
      expect(layer.mixingRatioKgPerKg).toBeGreaterThanOrEqual(0)
      expect(layer.mixingRatioKgPerKg).toBeLessThanOrEqual(0.017)
      const mixedTheta = layer.temperatureK / exner(layer.pressurePa)
      expect(mixedTheta).toBeGreaterThanOrEqual(Math.min(...theta) - 1e-12)
      expect(mixedTheta).toBeLessThanOrEqual(Math.max(...theta) + 1e-12)
    }
    expect(mixed.layers[2].mixingRatioKgPerKg).toBeLessThan(layers[2].mixingRatioKgPerKg)
    expect(mixed.layers[0].mixingRatioKgPerKg).toBeGreaterThan(0)
  })

  it('keeps uniform vapor and potential temperature unchanged, not uniform actual temperature', () => {
    const neutral = column.map(layer => ({ ...layer, mixingRatioKgPerKg: 0.01, temperatureK: 300 * exner(layer.pressurePa) }))
    const result = mixBoundaryLayerColumn(neutral, surface, 900, constants)
    expect(result.layers).toEqual(neutral)
    expect([...result.warmingK]).toEqual([0, 0])
  })

  it('does not mix with zero wind, zero duration, or a single closed layer', () => {
    expect(mixBoundaryLayerColumn(column, { ...surface, windSpeedMPerS: 0 }, 900, constants).layers).toBe(column)
    expect(mixBoundaryLayerColumn(column, surface, 0, constants).layers).toBe(column)
    const single = [column[1]]
    expect(mixBoundaryLayerColumn(single, surface, 900, constants).layers).toBe(single)
  })

  it('rejects negative vapor, reversed layers, or a center at surface pressure', () => {
    expect(() => mixBoundaryLayerColumn([{ ...column[0], mixingRatioKgPerKg: -1 }], surface, 900, constants)).toThrow(RangeError)
    expect(() => mixBoundaryLayerColumn([column[1], column[0]], surface, 900, constants)).toThrow(RangeError)
    expect(() => mixBoundaryLayerColumn(column, { ...surface, surfacePressurePa: 95_000 }, 900, constants)).toThrow(RangeError)
  })
})
