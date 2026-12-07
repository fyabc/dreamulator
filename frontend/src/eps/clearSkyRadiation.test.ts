import { expect, it } from 'vitest'
import { clearSkyLongwaveTransmission } from './clearSkyLongwave'
import { solveShortwaveColumn, type ShortwaveForcing } from './shortwaveColumn'
import { solveLongwaveColumn } from './longwaveColumn'
import { radiativePaths, type RadiativeProfile } from './radiativePaths'

const profile: RadiativeProfile = {
  interfacePressurePa: Float64Array.of(0, 50_000, 100_000), layerTemperatureK: Float64Array.of(273, 273),
  gravityMPerS2: 9.80665, carbonDioxideMassFraction: 0,
  waterVaporMassFraction: new Float64Array(2), ozoneMassFraction: new Float64Array(2),
}
const sunlight: ShortwaveForcing = {
  incomingShortwaveWPerM2: 400, zenithCosine: 0.5, visibleIrradianceFraction: 0.517,
  visibleSurfaceAlbedo: 0.25, nearInfraredSurfaceAlbedo: 0.25, rayleighSpectralScale: 0,
}

it('integrates hydrostatic paths in pressure, with different weights for solar ozone and thermal gases', () => {
  const wet = radiativePaths({ ...profile, waterVaporMassFraction: Float64Array.of(0.01, 0.01),
    ozoneMassFraction: Float64Array.of(1e-6, 1e-6), carbonDioxideMassFraction: 0.001 })
  const expectedWaterPath = 0.1 * 0.01 * (100_000 / profile.gravityMPerS2) * 0.5
  expect(wet.thermalWaterGPerCm2[2]).toBeCloseTo(expectedWaterPath, 13)
  expect(wet.thermalWaterGPerCm2[1]).toBeCloseTo(expectedWaterPath / 4, 13)
  expect(wet.solarWaterCm).toEqual(wet.thermalWaterGPerCm2)
  expect(wet.solarOzoneCmStp[2]).toBeCloseTo(wet.thermalOzoneCmStp[2] * 2, 13)
  expect(wet.thermalCo2CmStp[2]).toBeGreaterThan(0)
  const weakGravity = radiativePaths({ ...profile, gravityMPerS2: profile.gravityMPerS2 / 2, carbonDioxideMassFraction: 0.001 })
  expect(weakGravity.thermalCo2CmStp[2]).toBeCloseTo(2 * wet.thermalCo2CmStp[2], 13)
  expect(() => radiativePaths({ ...profile, interfacePressurePa: Float64Array.of(0, 0, 1) })).toThrow(RangeError)
})

it('is transparent with no gas, and more water or carbon dioxide reduces longwave escape from a warm surface', () => {
  const base = radiativePaths(profile)
  const wet = radiativePaths({ ...profile, waterVaporMassFraction: Float64Array.of(0.001, 0.02) })
  const carbon = radiativePaths({ ...profile, carbonDioxideMassFraction: 0.001 })
  /** Solve the fixed column while varying the clear-sky absorption input. */
  const emission = (paths: typeof base, continuum: number) => solveLongwaveColumn({
    interfaceTemperatureK: Float64Array.of(230, 245, 270), pathTransmission: clearSkyLongwaveTransmission(paths, continuum),
    surfaceTemperatureK: 310, surfaceEmissivity: 1,
  }).outgoingAtTopWPerM2
  expect(clearSkyLongwaveTransmission(base, 0.03)).toEqual(Float64Array.of(1, 1, 1, 0, 1, 1, 0, 0, 1))
  expect(emission(wet, 0.03)).toBeLessThan(emission(wet, 0))
  expect(emission(wet, 0)).toBeLessThan(emission(base, 0))
  expect(emission(carbon, 0)).toBeLessThan(emission(base, 0))
})

it('subtracts the water overlap only in the carbon dioxide band of the longwave spectrum', () => {
  const continuum = 0.03
  const water = radiativePaths({ ...profile, waterVaporMassFraction: Float64Array.of(0.002, 0.004) })
  const carbon = radiativePaths({ ...profile, carbonDioxideMassFraction: 0.0004 * 44.0095 / 28.9703 })
  const wetCarbon = { ...water, thermalCo2CmStp: carbon.thermalCo2CmStp }
  /** Evaluate the reference water-vapor fit in the CO₂ overlap band. */
  const window = (pathGPerCm2: number) => 1 - 0.832 * ((pathGPerCm2 + 0.0286) ** 0.26 - 0.0286 ** 0.26)
  const waterPath = wetCarbon.thermalWaterGPerCm2[2]
  const waterOnly = clearSkyLongwaveTransmission(water, continuum)[2]
  const carbonOnly = clearSkyLongwaveTransmission(carbon, continuum)[2]
  const carbonBandAbsorption = (1 - carbonOnly) * window(waterPath) / window(0)
  expect(clearSkyLongwaveTransmission(wetCarbon, continuum)[2]).toBeCloseTo(
    waterOnly - carbonBandAbsorption, 14,
  )
})

it('keeps a continuous decreasing overlap window when the water path is very wet', () => {
  const dry = radiativePaths(profile)
  const carbon = { ...dry, thermalCo2CmStp: Float64Array.of(0, 150, 150) }
  const absorptionInDryAir = 1 - clearSkyLongwaveTransmission(carbon, 0)[1]
  const joinGPerCm2 = 2
  const nearJoinGPerCm2 = 1e-7
  const wetPaths = [0, joinGPerCm2 - nearJoinGPerCm2, joinGPerCm2, joinGPerCm2 + nearJoinGPerCm2, 4, 8, 16]
  const measurements = wetPaths.map(pathGPerCm2 => {
    const waterPath = Float64Array.of(0, pathGPerCm2, pathGPerCm2)
    const waterOnly = clearSkyLongwaveTransmission({ ...dry, thermalWaterGPerCm2: waterPath }, 0)[1]
    const both = clearSkyLongwaveTransmission({ ...carbon, thermalWaterGPerCm2: waterPath }, 0)[1]
    return { window: (waterOnly - both) / absorptionInDryAir, transmission: both }
  })
  expect(measurements[0].window).toBe(1)
  for (let index = 1; index < measurements.length; index++) {
    expect(measurements[index].window).toBeGreaterThan(0)
    expect(measurements[index].window).toBeLessThan(measurements[index - 1].window)
    expect(measurements[index].transmission).toBeLessThan(measurements[index - 1].transmission)
  }
  expect(measurements[1].window - measurements[3].window).toBeLessThan(1e-7)
})

it('joins the thin and thick water-line fits without jumping at the path threshold', () => {
  const dry = radiativePaths(profile)
  /** Isolate water-line absorption on the selected clear-sky path. */
  const absorption = (waterPathGPerCm2: number) => 1 - clearSkyLongwaveTransmission({
    ...dry, thermalWaterGPerCm2: Float64Array.of(0, waterPathGPerCm2, waterPathGPerCm2),
  }, 0)[1]
  const joinGPerCm2 = 0.010
  const proximityGPerCm2 = 1e-9
  const justBelow = absorption(joinGPerCm2 - proximityGPerCm2)
  const atJoin = absorption(joinGPerCm2)
  const justAbove = absorption(joinGPerCm2 + proximityGPerCm2)
  expect(absorption(0)).toBe(0)
  expect(justBelow).toBeLessThan(atJoin)
  expect(atJoin).toBeLessThan(justAbove)
  expect(justAbove - justBelow).toBeLessThan(3e-8)
  expect(absorption(0.19) - atJoin).toBeCloseTo(0.240, 14)
})

it('uses a continuous pressure-weighted carbon dioxide curve with a transparent zero path', () => {
  const dry = radiativePaths(profile)
  /** Isolate CO₂ absorption on the selected clear-sky path. */
  const absorption = (carbonPathCmStp: number) => 1 - clearSkyLongwaveTransmission({
    ...dry, thermalCo2CmStp: Float64Array.of(0, carbonPathCmStp, carbonPathCmStp),
  }, 0)[1]
  const nearJoinCmStp = 1e-8
  const atJoin = absorption(1)
  const below = absorption(1 - nearJoinCmStp)
  const above = absorption(1 + nearJoinCmStp)
  expect(absorption(0)).toBe(0)
  expect(absorption(0.1)).toBeCloseTo(
    0.0676 * (0.11022 ** 0.421 - 0.01022 ** 0.421), 14,
  )
  expect(below).toBeLessThan(atJoin)
  expect(atJoin).toBeLessThan(above)
  expect(above - below).toBeLessThan(1e-9)
  expect(absorption(10) - atJoin).toBeCloseTo(0.0546, 14)
})

it('adds the continuum absorptivity to the band sum without attenuating it by the fitted line transmission', () => {
  const wet = radiativePaths({ ...profile, carbonDioxideMassFraction: 0.00061,
    waterVaporMassFraction: Float64Array.of(0.001, 0.006) })
  const waterPathGPerCm2 = wet.thermalWaterGPerCm2[2]
  const continuumPerGPerCm2 = 0.024
  const absorptionWithoutContinuum = 1 - clearSkyLongwaveTransmission(wet, 0)[2]
  const absorptionWithContinuum = 1 - clearSkyLongwaveTransmission(wet, continuumPerGPerCm2)[2]
  expect(absorptionWithoutContinuum).toBeGreaterThan(0.5)
  expect(absorptionWithContinuum - absorptionWithoutContinuum)
    .toBeCloseTo(1 - Math.exp(-continuumPerGPerCm2 * waterPathGPerCm2), 14)
  expect(clearSkyLongwaveTransmission(wet, 100)[2]).toBe(0)
  expect(clearSkyLongwaveTransmission(wet, 100)[0]).toBe(1)
})

it.each([0.0004, 0.0016])('retains monotone path transmission in a wet column at CO2 mole fraction %s', co2MoleFraction => {
  const wet = radiativePaths({ ...profile,
    carbonDioxideMassFraction: co2MoleFraction * 44.0095 / 28.9703,
    waterVaporMassFraction: Float64Array.of(0.001, 0.01),
  })
  const transmission = clearSkyLongwaveTransmission(wet, 0.024)
  expect(transmission[2]).toBeGreaterThan(0)
  expect(transmission[2]).toBeLessThan(Math.min(transmission[1], transmission[5]))
  const column = solveLongwaveColumn({
    interfaceTemperatureK: Float64Array.of(230, 250, 275), pathTransmission: transmission,
    surfaceTemperatureK: 290, surfaceEmissivity: 0.98,
  })
  expect(column.layerHeatingWPerM2.reduce((sum, layer) => sum + layer, column.surfaceHeatingWPerM2))
    .toBeCloseTo(-column.outgoingAtTopWPerM2, 12)
})

it('does not insert shortwave energy at night or absorb it in a transparent atmosphere', () => {
  const paths = radiativePaths(profile)
  const day = solveShortwaveColumn(paths, sunlight)
  const night = solveShortwaveColumn(paths, { ...sunlight, incomingShortwaveWPerM2: 0, zenithCosine: -1 })
  expect(day.upwardWPerM2).toEqual(Float64Array.of(100, 100, 100))
  expect(day.layerHeatingWPerM2).toEqual(Float64Array.of(0, 0))
  expect(day.surfaceHeatingWPerM2).toBe(300)
  expect(night.downwardWPerM2).toEqual(Float64Array.of(0, 0, 0))
  expect(night.upwardWPerM2).toEqual(Float64Array.of(0, 0, 0))
})

it('uses mass-scaled Rayleigh scattering for both beams and closes multiple reflections exactly', () => {
  const paths = radiativePaths({ ...profile, gravityMPerS2: profile.gravityMPerS2 / 2 })
  const result = solveShortwaveColumn(paths, { ...sunlight, rayleighSpectralScale: 1, visibleIrradianceFraction: 1 })
  const directTransmission = (1 - 0.219 / (1 + 0.816 * sunlight.zenithCosine)) ** 2
  const diffuseTransmission = 0.856 ** 2
  const expectedSurfacePower = 400 * directTransmission * 0.75 / (1 - 0.25 * (1 - diffuseTransmission))
  expect(result.surfaceHeatingWPerM2).toBeCloseTo(expectedSurfacePower, 12)
  expect(result.upwardWPerM2[0]).toBeCloseTo(400 - expectedSurfacePower, 12)
  expect(Math.max(...result.layerHeatingWPerM2.map(Math.abs))).toBeLessThan(1e-12)
})

it.each([0, 0.3297, 0.517, 0.99, 1])('limits broadband vapor absorption to the available infrared energy with visible fraction %s', visibleIrradianceFraction => {
  const paths = radiativePaths({ ...profile, waterVaporMassFraction: Float64Array.of(0, 0.008) })
  const pathCm = paths.solarWaterCm[2] * 35 / Math.sqrt(1 + 1224 * sunlight.zenithCosine ** 2)
  const fittedAbsorption = 2.9 * pathCm / ((1 + 141.5 * pathCm) ** 0.635 + 5.925 * pathCm)
  const result = solveShortwaveColumn(paths, { ...sunlight, visibleIrradianceFraction,
    visibleSurfaceAlbedo: 0, nearInfraredSurfaceAlbedo: 0 })
  const absorbed = sunlight.incomingShortwaveWPerM2 * Math.min(fittedAbsorption, 1 - visibleIrradianceFraction)
  expect(result.downwardWPerM2[2]).toBeCloseTo(sunlight.incomingShortwaveWPerM2 - absorbed, 12)
  expect(result.layerHeatingWPerM2[0]).toBe(0)
  expect(result.layerHeatingWPerM2[1]).toBeCloseTo(absorbed, 12)
})

it.each([0, 1])('absorbs the appropriate gas on each pass without creating energy in band %s', visibleIrradianceFraction => {
  const paths = radiativePaths({ ...profile, waterVaporMassFraction: Float64Array.of(0, 0.02),
    ozoneMassFraction: Float64Array.of(5e-6, 0) })
  const result = solveShortwaveColumn(paths, { ...sunlight, visibleIrradianceFraction })
  expect(result.layerHeatingWPerM2[visibleIrradianceFraction === 1 ? 0 : 1]).toBeGreaterThan(0)
  expect(result.layerHeatingWPerM2[visibleIrradianceFraction === 1 ? 1 : 0]).toBe(0)
  expect(result.upwardWPerM2[0]).toBeLessThan(result.upwardWPerM2[2])
  expect(result.surfaceHeatingWPerM2).toBeLessThan(300)
  expect(result.layerHeatingWPerM2.reduce((sum, heating) => sum + heating, result.surfaceHeatingWPerM2))
    .toBeCloseTo(400 - result.upwardWPerM2[0], 12)
})
