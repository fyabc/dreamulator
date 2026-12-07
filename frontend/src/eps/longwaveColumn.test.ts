import { expect, it } from 'vitest'
import { cloudLongwaveTransmission } from './cloudLongwave'
import { lowestRadiatingInterfaceTemperatureK, solveEpsLongwaveColumn, solveLongwaveColumn } from './longwaveColumn'

/** Evaluate the independent blackbody flux used in assertions. */
const blackbody = (temperatureK: number) => 5.670374419e-8 * temperatureK ** 4

/** Assemble the reference two-layer longwave column and its path transmissions. */
function column(upperLayer: number, lowerLayer: number, entirePath: number) {
  return {
    interfaceTemperatureK: Float64Array.of(220, 250, 280),
    pathTransmission: Float64Array.of(1, upperLayer, entirePath, 0, 1, lowerLayer, 0, 0, 1),
    surfaceTemperatureK: 290, surfaceEmissivity: 0.8,
  }
}

it('passes surface emission through a transparent atmosphere without atmospheric heating', () => {
  const result = solveLongwaveColumn(column(1, 1, 1))
  expect(result.outgoingAtTopWPerM2).toBe(0.8 * blackbody(290))
  expect(result.downwardWPerM2).toEqual(Float64Array.of(0, 0, 0))
  expect(result.layerHeatingWPerM2).toEqual(Float64Array.of(0, 0))
  expect(result.surfaceHeatingWPerM2).toBe(-result.outgoingAtTopWPerM2)
})

it('uses the nearest interface to emit from an opaque layer in each direction', () => {
  const result = solveLongwaveColumn(column(0, 0, 0))
  expect(result.upwardWPerM2[0]).toBe(blackbody(220))
  expect(result.upwardWPerM2[1]).toBe(blackbody(250))
  expect(result.downwardWPerM2[2]).toBe(blackbody(280))
  expect(result.surfaceHeatingWPerM2).toBeCloseTo(0.8 * (blackbody(280) - blackbody(290)), 12)
})

it('conditions EPS emission on the upper column without changing the direct path from the surface', () => {
  const localTransmission = 0.6
  const topToGround = 0.48
  /** Infer the effective lower-layer source flux from the column result. */
  const sourceFlux = (topToLowerLayer: number) => {
    const result = solveEpsLongwaveColumn({ ...column(topToLowerLayer, localTransmission, topToGround),
      layerTemperatureK: Float64Array.of(240, 280), surfaceEmissivity: 1 })
    const fromLowestAir = result.upwardWPerM2[1] - localTransmission * blackbody(290)
    const conditional = topToGround / topToLowerLayer
    const depth = -1 / Math.log(conditional) - conditional / (1 - conditional)
    const upperFace = (blackbody(240) + blackbody(280)) / 2
    const lowerFace = 2 * blackbody(280) - upperFace
    expect(fromLowestAir).toBeCloseTo((1 - localTransmission) * (upperFace + depth * (lowerFace - upperFace)), 12)
    expect(result.layerHeatingWPerM2.reduce((sum, heating) => sum + heating, result.surfaceHeatingWPerM2))
      .toBeCloseTo(-result.outgoingAtTopWPerM2, 12)
    return fromLowestAir
  }
  expect(sourceFlux(0.6)).toBeGreaterThan(sourceFlux(0.8))
})

it('uses a local source depth below an exactly opaque upper column', () => {
  const localTransmission = 0.4
  const result = solveEpsLongwaveColumn({ ...column(0, localTransmission, 0),
    layerTemperatureK: Float64Array.of(240, 280), surfaceEmissivity: 1 })
  const depth = -1 / Math.log(localTransmission) - localTransmission / (1 - localTransmission)
  const upperFace = (blackbody(240) + blackbody(280)) / 2
  const lowerFace = 2 * blackbody(280) - upperFace
  expect(result.upwardWPerM2[1]).toBeCloseTo(localTransmission * blackbody(290)
    + (1 - localTransmission) * (upperFace + depth * (lowerFace - upperFace)), 12)
  expect(result.downwardWPerM2.every(Number.isFinite)).toBe(true)
})

it('uses the prescribed broadband path rather than multiplying adjacent transmissions', () => {
  const input = { ...column(0.9, 0.8, 0.78), surfaceTemperatureK: 300, surfaceEmissivity: 1,
    interfaceTemperatureK: Float64Array.of(240, 240, 240) }
  const result = solveLongwaveColumn(input)
  expect(result.outgoingAtTopWPerM2).toBeCloseTo(0.78 * blackbody(300) + 0.22 * blackbody(240), 12)
  expect(result.downwardWPerM2[2]).toBeCloseTo(0.22 * blackbody(240), 12)
  const total = result.layerHeatingWPerM2.reduce((sum, heating) => sum + heating, result.surfaceHeatingWPerM2)
  expect(total).toBeCloseTo(-result.outgoingAtTopWPerM2, 12)
})

it.each([0.2, 1 - 1e-9])('integrates a linear Planck profile in both directions at transmission %s', transmission => {
  const input = {
    interfaceTemperatureK: Float64Array.of(200, 300), pathTransmission: Float64Array.of(1, transmission, 0, 1),
    surfaceTemperatureK: 0, surfaceEmissivity: 1,
  }
  const result = solveLongwaveColumn(input)
  const opticalDepth = -Math.log(transmission)
  const slices = 8192
  let upward = 0
  let downward = 0
  for (let slice = 0; slice < slices; slice++) {
    const fraction = (slice + 0.5) / slices
    const source = blackbody(200) * (1 - fraction) + blackbody(300) * fraction
    upward += source * Math.exp(-opticalDepth * fraction) * opticalDepth / slices
    downward += source * Math.exp(-opticalDepth * (1 - fraction)) * opticalDepth / slices
  }
  expect(result.upwardWPerM2[0] / upward).toBeCloseTo(1, 7)
  expect(result.downwardWPerM2[1] / downward).toBeCloseTo(1, 7)
})

it.each([200, 240, 260, 300])('integrates both halves when the layer center is %i K', centerK => {
  const transmission = 0.6
  const result = solveLongwaveColumn({
    interfaceTemperatureK: Float64Array.of(240, 260), layerTemperatureK: Float64Array.of(centerK),
    pathTransmission: Float64Array.of(1, transmission, 0, 1), surfaceTemperatureK: 0, surfaceEmissivity: 1,
  })
  const opticalDepth = -Math.log(transmission)
  const slices = 8192
  let upward = 0
  let downward = 0
  for (let slice = 0; slice < slices; slice++) {
    const fraction = (slice + 0.5) / slices
    const source = fraction < 0.5
      ? blackbody(240) + (blackbody(centerK) - blackbody(240)) * (2 * fraction)
      : blackbody(centerK) + (blackbody(260) - blackbody(centerK)) * (2 * fraction - 1)
    upward += source * Math.exp(-opticalDepth * fraction) * opticalDepth / slices
    downward += source * Math.exp(-opticalDepth * (1 - fraction)) * opticalDepth / slices
  }
  expect(result.upwardWPerM2[0] / upward).toBeCloseTo(1, 7)
  expect(result.downwardWPerM2[1] / downward).toBeCloseTo(1, 7)
  expect(result.layerHeatingWPerM2[0] + result.surfaceHeatingWPerM2).toBeCloseTo(-result.outgoingAtTopWPerM2, 12)
})

it('preserves directional emission for a monotonic profile', () => {
  const input = column(0.9, 0.8, 0.78)
  /** Convert the mean of two blackbody source strengths back to a temperature. */
  const midpointK = (aboveK: number, belowK: number) => ((aboveK ** 4 + belowK ** 4) / 2) ** 0.25
  const split = solveLongwaveColumn({ ...input, layerTemperatureK: Float64Array.of(midpointK(220, 250), midpointK(250, 280)) })
  const linear = solveLongwaveColumn(input)
  for (const [level, flux] of linear.upwardWPerM2.entries()) expect(split.upwardWPerM2[level]).toBeCloseTo(flux, 10)
  for (const [level, flux] of linear.downwardWPerM2.entries()) expect(split.downwardWPerM2[level]).toBeCloseTo(flux, 10)
})

it('uses the skin temperature for atmospheric reconstruction only when it reverses the lapse', () => {
  expect(lowestRadiatingInterfaceTemperatureK(270, 280, 260)).toBe(260)
  expect(lowestRadiatingInterfaceTemperatureK(280, 270, 285)).toBe(285)
  expect(lowestRadiatingInterfaceTemperatureK(270, 280, 290)).toBe(280)
  expect(lowestRadiatingInterfaceTemperatureK(270, 280, 280)).toBe(280)
})

it('rejects nonphysical paths and emissivity instead of clamping the energy budget', () => {
  expect(() => solveLongwaveColumn(column(0.9, 0.8, 0.85))).toThrow(RangeError)
  expect(() => solveLongwaveColumn(column(0.9, 0.8, NaN))).toThrow(RangeError)
  expect(() => solveLongwaveColumn({ ...column(1, 1, 1), surfaceEmissivity: 1.1 })).toThrow(RangeError)
  expect(() => solveLongwaveColumn({ ...column(1, 1, 1), layerTemperatureK: Float64Array.of(235) })).toThrow(RangeError)
  expect(() => solveLongwaveColumn({ ...column(1, 1, 1), layerTemperatureK: Float64Array.of(235, NaN) })).toThrow(RangeError)
})

it('applies the overlap of independent cloud layers to each clear-sky path', () => {
  const input = column(0.9, 0.8, 0.78)
  const combined = cloudLongwaveTransmission(input.pathTransmission, {
    layerCloudFraction: Float64Array.of(0.25, 0.6), optics: { kind: 'gray', emissivity: 0.8 },
  })
  expect(combined[1]).toBeCloseTo(0.9 * 0.8, 14)
  expect(combined[5]).toBeCloseTo(0.8 * 0.52, 14)
  expect(combined[2]).toBeCloseTo(0.78 * 0.8 * 0.52, 14)
  expect(combined[4]).toBe(1)
  expect(input.pathTransmission).toEqual(column(0.9, 0.8, 0.78).pathTransmission)
})

it('uses in-cloud liquid water path to absorb and emit across both faces of a layer', () => {
  const input = { interfaceTemperatureK: Float64Array.of(250, 250), pathTransmission: Float64Array.of(1, 1, 0, 1),
    surfaceTemperatureK: 290, surfaceEmissivity: 1 }
  const cloudy = solveLongwaveColumn({ ...input, cloud: { layerCloudFraction: Float64Array.of(0.6),
    optics: { kind: 'liquid', inCloudLiquidWaterPathKgPerM2: Float64Array.of(0.02) } } })
  const absorption = 0.6 * (1 - Math.exp(-1.66 * 100 * 0.02))
  expect(cloudy.upwardWPerM2[0]).toBeCloseTo((1 - absorption) * blackbody(290) + absorption * blackbody(250), 12)
  expect(cloudy.downwardWPerM2[1]).toBeCloseTo(absorption * blackbody(250), 12)
  expect(cloudy.layerHeatingWPerM2[0] + cloudy.surfaceHeatingWPerM2).toBeCloseTo(-cloudy.outgoingAtTopWPerM2, 12)
})

it('reduces to the clear column in cloud-free and zero-condensate limits', () => {
  const input = column(0.9, 0.8, 0.78)
  const clear = solveLongwaveColumn(input)
  expect(solveLongwaveColumn({ ...input, cloud: { layerCloudFraction: Float64Array.of(0, 0),
    optics: { kind: 'gray', emissivity: 1 } } })).toEqual(clear)
  expect(solveLongwaveColumn({ ...input, cloud: { layerCloudFraction: Float64Array.of(1, 0.5),
    optics: { kind: 'liquid', inCloudLiquidWaterPathKgPerM2: Float64Array.of(0, 0) } } })).toEqual(clear)
})

it('rejects invalid cloud data and does not let clouds conceal impossible gas transmission', () => {
  const input = column(0.9, 0.8, 0.78)
  expect(() => solveLongwaveColumn({ ...input, cloud: { layerCloudFraction: Float64Array.of(0.6),
    optics: { kind: 'gray', emissivity: 1 } } })).toThrow(RangeError)
  expect(() => solveLongwaveColumn({ ...input, cloud: { layerCloudFraction: Float64Array.of(0.6, NaN),
    optics: { kind: 'gray', emissivity: 1 } } })).toThrow(RangeError)
  expect(() => solveLongwaveColumn({ ...input, cloud: { layerCloudFraction: Float64Array.of(0.6, 0.4),
    optics: { kind: 'liquid', inCloudLiquidWaterPathKgPerM2: Float64Array.of(0.1, -0.1) } } })).toThrow(RangeError)
  expect(() => solveLongwaveColumn({ ...column(0.9, 0.8, 0.85), cloud: { layerCloudFraction: Float64Array.of(1, 0),
    optics: { kind: 'gray', emissivity: 1 } } })).toThrow(RangeError)
})
