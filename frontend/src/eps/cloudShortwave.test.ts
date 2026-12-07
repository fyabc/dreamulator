import { expect, it } from 'vitest'
import { addShortwaveLayers, liquidCloudShortwaveTransfer } from './cloudShortwave'
import { radiativePaths } from './radiativePaths'
import { solveShortwaveColumn } from './shortwaveColumn'

const paths = radiativePaths({ interfacePressurePa: Float64Array.of(0, 65_000, 100_000),
  layerTemperatureK: Float64Array.of(250, 285), waterVaporMassFraction: Float64Array.of(1e-4, 0.01),
  carbonDioxideMassFraction: 0, ozoneMassFraction: Float64Array.of(5e-6, 0), gravityMPerS2: 9.80665 })
const dryPaths = radiativePaths({ interfacePressurePa: Float64Array.of(0, 100_000),
  layerTemperatureK: Float64Array.of(280), waterVaporMassFraction: Float64Array.of(0),
  carbonDioxideMassFraction: 0, ozoneMassFraction: Float64Array.of(0), gravityMPerS2: 9.80665 })
const sun = { incomingShortwaveWPerM2: 500, zenithCosine: 0.5, visibleIrradianceFraction: 0.517,
  visibleSurfaceAlbedo: 0.3, nearInfraredSurfaceAlbedo: 0.15, rayleighSpectralScale: 1 }
const cloud = { layerCloudFraction: Float64Array.of(0.5, 0.75), inCloudLiquidWaterPathKgPerM2: Float64Array.of(0.02, 0.2) }

it('adds asymmetric cloud and ground reflectors by summing all returns', () => {
  const fromAbove = { reflectance: 0.35, transmittance: 0.6 }
  const fromBelow = { reflectance: 0.25, transmittance: 0.5 }
  const albedo = 0.8
  const incident = 500
  const result = addShortwaveLayers([{ fromAbove, fromBelow }], albedo, incident)
  const geometricSeries = Array.from({ length: 32 }, (_, order) => (albedo * fromBelow.reflectance) ** order)
    .reduce((sum, term) => sum + term, 0)
  const ground = incident * fromAbove.transmittance * geometricSeries
  expect(result.downward[1]).toBeCloseTo(ground, 12)
  expect(result.upward[0]).toBeCloseTo(incident * fromAbove.reflectance + ground * albedo * fromBelow.transmittance, 12)
  expect(result.upward[1]).toBeCloseTo(ground * albedo, 12)
})

it.each([0.65, 0.04])('matches the near-infrared equations and absorption floor at cosine %s', cosine => {
  const depth = 28
  const albedo = 1 - Math.max(1e-4, 0.0045 * cosine ** 2 * Math.log(1000 / depth))
  const backscatter = 0.045 * Math.sqrt(cosine) / Math.log(3 + 0.1 * depth)
  const ratio = Math.sqrt((1 - albedo + 2 * backscatter * albedo) / (1 - albedo))
  const scaledDepth = depth / cosine * Math.sqrt((1 - albedo) * (1 - albedo + 2 * backscatter * albedo))
  const denominator = (ratio + 1) ** 2 * Math.exp(scaledDepth) - (ratio - 1) ** 2 * Math.exp(-scaledDepth)
  const result = liquidCloudShortwaveTransfer(depth, cosine, 'near-infrared')
  expect(result.transmittance).toBeCloseTo(4 * ratio / denominator, 14)
  expect(result.reflectance).toBeCloseTo((Math.exp(scaledDepth) - Math.exp(-scaledDepth)) * (ratio ** 2 - 1) / denominator, 14)
})

it.each([0, 0.0005, 0.008, 0.4])('adds the reference optical water offset at %s kg/m² only in the cloudy area', waterPath => {
  const incident = { ...sun, visibleIrradianceFraction: 1, rayleighSpectralScale: 0, visibleSurfaceAlbedo: 0 }
  const fraction = 0.6
  const opticalDepth = 2 * Math.log10(waterPath * 1000 + 1.5) ** 3.9
  const cloudBackscatter = 0.0641 * opticalDepth / Math.sqrt(incident.zenithCosine)
  const reflected = incident.incomingShortwaveWPerM2 * fraction * cloudBackscatter / (1 + cloudBackscatter)
  const result = solveShortwaveColumn(dryPaths, incident, { layerCloudFraction: Float64Array.of(fraction),
    inCloudLiquidWaterPathKgPerM2: Float64Array.of(waterPath) })
  expect(result.upwardWPerM2[0]).toBeCloseTo(reflected, 12)
  expect(result.surfaceHeatingWPerM2).toBeCloseTo(incident.incomingShortwaveWPerM2 - reflected, 12)
  expect(result.layerHeatingWPerM2[0]).toBeCloseTo(0, 12)
})

it.each(['visible', 'near-infrared'] as const)('uses an independent diffuse cloud angle above a reflecting ground in %s', band => {
  const albedo = 0.6
  const incident = { ...sun, zenithCosine: 0.27, visibleIrradianceFraction: Number(band === 'visible'),
    rayleighSpectralScale: 0, visibleSurfaceAlbedo: albedo, nearInfraredSurfaceAlbedo: albedo }
  const waterPath = 0.05
  const fraction = 0.6
  const opticalDepth = 2 * Math.log10(waterPath * 1000 + 1.5) ** 3.9
  const direct = liquidCloudShortwaveTransfer(opticalDepth, incident.zenithCosine, band)
  const diffuse = liquidCloudShortwaveTransfer(opticalDepth, 0.5, band)
  const ground = incident.incomingShortwaveWPerM2 * (1 - fraction * (1 - direct.transmittance)) / (1 - albedo * fraction * diffuse.reflectance)
  const reflected = incident.incomingShortwaveWPerM2 * fraction * direct.reflectance + albedo * ground * (1 - fraction * (1 - diffuse.transmittance))
  const result = solveShortwaveColumn(dryPaths, incident, { layerCloudFraction: Float64Array.of(fraction),
    inCloudLiquidWaterPathKgPerM2: Float64Array.of(waterPath) })
  expect(result.downwardWPerM2[1]).toBeCloseTo(ground, 12)
  expect(result.upwardWPerM2[0]).toBeCloseTo(reflected, 12)
})

it.each([1, 0.5, 1e-6, Number.MIN_VALUE])('gives finite, passive water cloud optical properties at cosine %s', cosine => {
  for (const opticalDepth of [0, Number.MIN_VALUE, 1e-6, 10, 100, 1000]) {
    const visible = liquidCloudShortwaveTransfer(opticalDepth, cosine, 'visible')
    const infrared = liquidCloudShortwaveTransfer(opticalDepth, cosine, 'near-infrared')
    expect(visible.reflectance + visible.transmittance).toBeCloseTo(1, 14)
    expect(infrared.reflectance).toBeGreaterThanOrEqual(0)
    expect(infrared.transmittance).toBeGreaterThanOrEqual(0)
    expect(infrared.reflectance + infrared.transmittance).toBeLessThanOrEqual(1 + 1e-14)
  }
  const infrared = liquidCloudShortwaveTransfer(10, cosine, 'near-infrared')
  if (cosine >= 0.5) expect(1 - infrared.reflectance - infrared.transmittance).toBeGreaterThan(0)
})

it('closes the full shortwave budget with two partly cloudy layers and a reflecting ground', () => {
  const clear = solveShortwaveColumn(paths, sun)
  const cloudy = solveShortwaveColumn(paths, sun, cloud)
  expect(cloudy.upwardWPerM2[0]).toBeGreaterThan(clear.upwardWPerM2[0])
  expect(cloudy.surfaceHeatingWPerM2).toBeLessThan(clear.surfaceHeatingWPerM2)
  expect(cloudy.layerHeatingWPerM2.every(heating => heating > 0)).toBe(true)
  expect(cloudy.layerHeatingWPerM2.reduce((total, heating) => total + heating, cloudy.surfaceHeatingWPerM2))
    .toBeCloseTo(cloudy.absorbedAtTopWPerM2, 12)
})

it('uses one mixed downward reflectance in both the reflection sum and the interface flux', () => {
  const dryColumn = radiativePaths({ interfacePressurePa: Float64Array.of(0, 50_000, 100_000),
    layerTemperatureK: Float64Array.of(260, 280), waterVaporMassFraction: new Float64Array(2),
    carbonDioxideMassFraction: 0, ozoneMassFraction: new Float64Array(2), gravityMPerS2: 9.80665 })
  const incident = { ...sun, zenithCosine: 0.18, visibleIrradianceFraction: 1, visibleSurfaceAlbedo: 0, rayleighSpectralScale: 0 }
  /** Evaluate the reference visible cloud reflection fit for the test path. */
  const visibleReflectance = (waterPath: number, cosine: number) => {
    const opticalDepth = 2 * Math.log10(1000 * waterPath + 1.5) ** 3.9
    const slantBackscatter = 0.0641 * opticalDepth / Math.sqrt(cosine)
    return slantBackscatter / (1 + slantBackscatter)
  }
  const upperCover = cloud.layerCloudFraction[0]
  const lowerCover = cloud.layerCloudFraction[1]
  const upperDirect = upperCover * visibleReflectance(cloud.inCloudLiquidWaterPathKgPerM2[0], incident.zenithCosine)
  const upperDiffuse = upperCover * visibleReflectance(cloud.inCloudLiquidWaterPathKgPerM2[0], 0.5)
  const lowerDirect = visibleReflectance(cloud.inCloudLiquidWaterPathKgPerM2[1], incident.zenithCosine)
  const lowerDiffuse = visibleReflectance(cloud.inCloudLiquidWaterPathKgPerM2[1], 0.5)
  const lowerMixed = lowerCover * ((1 - upperCover) * lowerDirect + upperCover * lowerDiffuse)
  const downwardBetween = incident.incomingShortwaveWPerM2 * (1 - upperDirect) / (1 - upperDiffuse * lowerMixed)
  const result = solveShortwaveColumn(dryColumn, incident, cloud)
  expect(result.downwardWPerM2[1]).toBeCloseTo(downwardBetween, 12)
  expect(result.upwardWPerM2[1]).toBeCloseTo(downwardBetween * lowerMixed, 12)
  expect(result.surfaceHeatingWPerM2).toBeCloseTo(downwardBetween * (1 - lowerMixed), 12)
})

it.each([0.18, 0.82])('does not heat a purely scattering multilayer column at cosine %s', zenithCosine => {
  const dryColumn = radiativePaths({ interfacePressurePa: Float64Array.of(0, 30_000, 65_000, 100_000),
    layerTemperatureK: Float64Array.of(240, 260, 280), waterVaporMassFraction: new Float64Array(3),
    carbonDioxideMassFraction: 0, ozoneMassFraction: new Float64Array(3), gravityMPerS2: 9.80665 })
  const result = solveShortwaveColumn(dryColumn, { ...sun, zenithCosine, visibleIrradianceFraction: 1,
    visibleSurfaceAlbedo: 0, rayleighSpectralScale: 0 }, { layerCloudFraction: Float64Array.of(0.41, 0.62, 0.8),
    inCloudLiquidWaterPathKgPerM2: Float64Array.of(0.028, 0.043, 0.055) })
  for (const heating of result.layerHeatingWPerM2) expect(heating).toBeCloseTo(0, 12)
  expect(result.upwardWPerM2[0] + result.surfaceHeatingWPerM2).toBeCloseTo(sun.incomingShortwaveWPerM2, 12)
})

it('uses separate cloudy and vapor-only areas for near-infrared absorption in the same layer', () => {
  const moistPaths = radiativePaths({ interfacePressurePa: Float64Array.of(0, 100_000),
    layerTemperatureK: Float64Array.of(280), waterVaporMassFraction: Float64Array.of(0.007),
    carbonDioxideMassFraction: 0, ozoneMassFraction: Float64Array.of(0), gravityMPerS2: 9.80665 })
  const incident = { ...sun, visibleIrradianceFraction: 0, nearInfraredSurfaceAlbedo: 0 }
  const prescribed = { layerCloudFraction: Float64Array.of(1), inCloudLiquidWaterPathKgPerM2: Float64Array.of(0.04) }
  const cloudOnly = solveShortwaveColumn(dryPaths, incident, prescribed)
  const vaporOnly = solveShortwaveColumn(moistPaths, incident)
  const fraction = 0.6
  const mixed = solveShortwaveColumn(moistPaths, incident, { ...prescribed, layerCloudFraction: Float64Array.of(fraction) })
  expect(mixed.upwardWPerM2[0]).toBeCloseTo(fraction * cloudOnly.upwardWPerM2[0], 12)
  expect(mixed.surfaceHeatingWPerM2).toBeCloseTo(fraction * cloudOnly.surfaceHeatingWPerM2 + (1 - fraction) * vaporOnly.surfaceHeatingWPerM2, 12)
  expect(mixed.layerHeatingWPerM2[0]).toBeCloseTo(fraction * cloudOnly.layerHeatingWPerM2[0] + (1 - fraction) * vaporOnly.layerHeatingWPerM2[0], 12)
})

it.each([0, 0.3297, 0.517])('scales the vapor slant path below a partly cloudy layer with visible fraction %s', visibleIrradianceFraction => {
  const profile = { interfacePressurePa: Float64Array.of(0, 65_000, 100_000),
    layerTemperatureK: Float64Array.of(260, 280), carbonDioxideMassFraction: 0,
    ozoneMassFraction: new Float64Array(2), gravityMPerS2: 9.80665 }
  const moistPaths = radiativePaths({ ...profile, waterVaporMassFraction: Float64Array.of(0, 0.007) })
  const dryColumn = radiativePaths({ ...profile, waterVaporMassFraction: new Float64Array(2) })
  const incident = { ...sun, zenithCosine: 0.18, visibleIrradianceFraction, visibleSurfaceAlbedo: 0, nearInfraredSurfaceAlbedo: 0 }
  const fraction = 0.6
  const prescribed = { layerCloudFraction: Float64Array.of(fraction, 0), inCloudLiquidWaterPathKgPerM2: Float64Array.of(0.04, 0) }
  const dry = solveShortwaveColumn(dryColumn, incident, prescribed)
  const dryVisible = solveShortwaveColumn(dryColumn, { ...incident, visibleIrradianceFraction: 1,
    incomingShortwaveWPerM2: incident.incomingShortwaveWPerM2 * visibleIrradianceFraction }, prescribed)
  const moist = solveShortwaveColumn(moistPaths, incident, prescribed)
  const direct = 35 / Math.sqrt(1 + 1224 * incident.zenithCosine ** 2)
  const slantPath = ((1 - fraction) * direct + fraction * 1.66) * moistPaths.solarWaterCm[2]
  const gasTransmission = 1 - 2.9 * slantPath
    / ((1 - visibleIrradianceFraction) * ((1 + 141.5 * slantPath) ** 0.635 + 5.925 * slantPath))
  expect(moist.upwardWPerM2[0]).toBeCloseTo(dry.upwardWPerM2[0], 12)
  expect(moist.surfaceHeatingWPerM2).toBeCloseTo(dryVisible.surfaceHeatingWPerM2
    + (dry.surfaceHeatingWPerM2 - dryVisible.surfaceHeatingWPerM2) * gasTransmission, 12)
})

it('recovers the clear solution with no cloud cover, and returns no flux on the dark side', () => {
  expect(solveShortwaveColumn(paths, sun, { ...cloud, layerCloudFraction: new Float64Array(2) }))
    .toEqual(solveShortwaveColumn(paths, sun))
  const night = { ...sun, incomingShortwaveWPerM2: 0, zenithCosine: -0.2 }
  expect(solveShortwaveColumn(paths, night, cloud)).toEqual(solveShortwaveColumn(paths, night))
  const almostClear = solveShortwaveColumn(paths, sun, { ...cloud, layerCloudFraction: Float64Array.of(1e-12, 1e-12) })
  const clear = solveShortwaveColumn(paths, sun)
  for (const [level, flux] of almostClear.upwardWPerM2.entries()) expect(flux).toBeCloseTo(clear.upwardWPerM2[level], 8)
  for (const [level, flux] of almostClear.downwardWPerM2.entries()) expect(flux).toBeCloseTo(clear.downwardWPerM2[level], 8)
})

it('validates the cloud fraction and liquid path independently, including at night', () => {
  expect(() => solveShortwaveColumn(paths, sun, { ...cloud, layerCloudFraction: Float64Array.of(-1, 1) })).toThrow(RangeError)
  const night = { ...sun, incomingShortwaveWPerM2: 0, zenithCosine: -1 }
  expect(() => solveShortwaveColumn(paths, night, { ...cloud, inCloudLiquidWaterPathKgPerM2: Float64Array.of(0, NaN) }))
    .toThrow(RangeError)
})

it('accepts matching a reference cloud fit as an input rather than retuning the solver', () => {
  const input = { ...sun, visibleIrradianceFraction: 1, rayleighSpectralScale: 0 }
  const stronger = { visibleBackscatter: 0.1, nearInfraredBackscatter: 0.045, nearInfraredAbsorption: 0.0045 }
  const clear = solveShortwaveColumn(paths, input, cloud)
  const cloudy = solveShortwaveColumn(paths, input, { ...cloud, albedoFit: stronger })
  expect(cloudy.upwardWPerM2[0]).toBeGreaterThan(clear.upwardWPerM2[0])
  expect(() => solveShortwaveColumn(paths, input, { ...cloud, albedoFit: { ...stronger, visibleBackscatter: -1 } })).toThrow(RangeError)
})
