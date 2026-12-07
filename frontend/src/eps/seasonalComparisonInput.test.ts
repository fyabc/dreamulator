import { expect, it } from 'vitest'
import { createRadiationProbeModel } from './radiativeAquaplanetProbe'
import { readSeasonalComparisonInput } from './seasonalComparisonInput'
import { createT21SpectralTables } from './spectralTransform'

const digest = 'ef'.repeat(32)
const seasonal = { format: 'dreamulator-eps-seasonal-comparison-v6', boundarySha256: digest,
  rotationPeriodDays: 3.1336, orbitalPeriodDays: 99.8195, stellarFluxWPerM2: 1254.85,
  eccentricity: 0.06786, obliquityDeg: 19.9, periapsisSolarLongitudeDeg: 82.68, epochMeanAnomalyDeg: 73,
  epochPrimeMeridianRightAscensionDeg: 187, radiusM: 6_817_205.4, referencePressurePa: 101_325,
  carbonDioxideMassFraction: 0.00108, shortwaveVisibleFraction: 0.39, initialLandTemperatureK: 273.16, initialSeaTemperatureK: 298,
  shortwaveRayleighSpectralScale: 0.749653015, openOceanAlbedo: 0.1,
  waterContinuumPerGPerCm2: 0.024,
  convectiveCloudRainfallDayS: 273_018.2,
  warmLandSnowAlbedo: 0.30668, coldLandSnowAlbedo: 0.53223,
  seaIceAlbedoAt273K: 0.4334774, maximumSeaIceAlbedo: 0.6058144,
  criticalRelativeHumidityByLayer: [0.95, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.95],
  stockCalendar: { stepS: 450, startStep: 23_040, stepsPerOrbit: 19_165, stepsPerSolarDay: 606 } }

it('preserves the explicit seasonal epoch and converts the two clocks separately', () => {
  const { dryConfig, orbit, initialLandTemperatureK, stockSpectralStepS } = readSeasonalComparisonInput(seasonal, digest, 10.2786)
  expect(dryConfig.gravityMPerS2).toBe(10.2786)
  expect(dryConfig.radiusM).toBe(6_817_205.4)
  expect(dryConfig.rotationRadPerS).toBe(orbit.rotationRadPerS)
  expect(2 * Math.PI / orbit.rotationRadPerS).toBeCloseTo(3.1336 * 86_400, 8)
  expect(orbit.orbitalPeriodS).toBe(99.8195 * 86_400)
  expect(orbit.epochMeanAnomalyRad).toBeCloseTo(73 * Math.PI / 180, 14)
  expect(orbit.epochPrimeMeridianRightAscensionRad).toBeCloseTo(187 * Math.PI / 180, 14)
  expect(initialLandTemperatureK).toBe(273.16)
  expect(stockSpectralStepS).toBeCloseTo(446.7706930693, 9)
  expect(readSeasonalComparisonInput({ ...seasonal, stockCalendar: { stepS: 900, startStep: 11_520,
    stepsPerOrbit: 9_583, stepsPerSolarDay: 303 } }, digest, 10.2786).stockSpectralStepS).toBeCloseTo(893.5413861386, 9)
})

it('rejects unpaired terrain, omitted epoch, and unbound orbit', () => {
  expect(() => readSeasonalComparisonInput(seasonal, '01'.repeat(32), 10.2786)).toThrow('shared surface boundary')
  expect(() => readSeasonalComparisonInput({ ...seasonal, epochMeanAnomalyDeg: undefined }, digest, 10.2786)).toThrow('epochMeanAnomalyDeg')
  expect(() => readSeasonalComparisonInput({ ...seasonal, eccentricity: 1 }, digest, 10.2786)).toThrow('eccentricity')
})

it('requires effective cloud settings instead of silently using the screening defaults', () => {
  const { waterContinuumPerGPerCm2, criticalRelativeHumidityByLayer, convectiveCloudRainfallDayS } =
    readSeasonalComparisonInput(seasonal, digest, 10.2786)
  expect(waterContinuumPerGPerCm2).toBe(0.024)
  expect(convectiveCloudRainfallDayS).toBe(273_018.2)
  expect([...criticalRelativeHumidityByLayer]).toEqual(seasonal.criticalRelativeHumidityByLayer)
  expect(() => readSeasonalComparisonInput({ ...seasonal, waterContinuumPerGPerCm2: undefined }, digest, 10.2786)).toThrow('waterContinuumPerGPerCm2')
  expect(() => readSeasonalComparisonInput({ ...seasonal, criticalRelativeHumidityByLayer: [0.8] }, digest, 10.2786)).toThrow('criticalRelativeHumidityByLayer')
  expect(() => readSeasonalComparisonInput({ ...seasonal, convectiveCloudRainfallDayS: undefined }, digest, 10.2786))
    .toThrow('convectiveCloudRainfallDayS')
})

it('requires ordered effective snow and ice albedos', () => {
  const parsed = readSeasonalComparisonInput(seasonal, digest, 10.2786)
  expect(parsed.landSnowAlbedo).toEqual({ warm: 0.30668, cold: 0.53223 })
  expect(parsed.seaIceAlbedo).toEqual({ at273K: 0.4334774, maximum: 0.6058144 })
  expect(() => readSeasonalComparisonInput({ ...seasonal, warmLandSnowAlbedo: undefined }, digest, 10.2786))
    .toThrow('warmLandSnowAlbedo')
  expect(() => readSeasonalComparisonInput({ ...seasonal, coldLandSnowAlbedo: 0.1 }, digest, 10.2786))
    .toThrow('coldLandSnowAlbedo')
  expect(() => readSeasonalComparisonInput({ ...seasonal, maximumSeaIceAlbedo: 0.2 }, digest, 10.2786))
    .toThrow('maximumSeaIceAlbedo')
})

it('requires explicit spectral scattering and open-ocean albedo, and rejects archived manifests', () => {
  const { shortwave } = readSeasonalComparisonInput(seasonal, digest, 10.2786)
  expect(shortwave).toEqual({ visibleIrradianceFraction: 0.39, rayleighSpectralScale: 0.749653015,
    visibleSurfaceAlbedo: 0.1, nearInfraredSurfaceAlbedo: 0.1 })
  expect(() => readSeasonalComparisonInput({ ...seasonal, openOceanAlbedo: 1.1 }, digest, 10.2786))
    .toThrow('openOceanAlbedo')
  expect(() => readSeasonalComparisonInput({ ...seasonal, shortwaveRayleighSpectralScale: -1 }, digest, 10.2786))
    .toThrow('shortwaveRayleighSpectralScale')
  expect(() => readSeasonalComparisonInput({ ...seasonal, shortwaveRayleighSpectralScale: undefined }, digest, 10.2786))
    .toThrow('shortwaveRayleighSpectralScale')
  expect(() => readSeasonalComparisonInput({ ...seasonal, format: 'dreamulator-eps-seasonal-comparison-v5' }, digest, 10.2786))
    .toThrow('v6 manifest')
})

it('rounds stock hour angles at the day boundary without resetting the orbit', () => {
  const { sampleSunlight, orbit } = readSeasonalComparisonInput(seasonal, digest, 10.2786)
  const { stepS, startStep, stepsPerOrbit, stepsPerSolarDay } = seasonal.stockCalendar
  const stepsToMidnight = stepsPerSolarDay - startStep % stepsPerSolarDay
  const before = sampleSunlight((stepsToMidnight - 1) * stepS, stepS)
  const after = sampleSunlight(stepsToMidnight * stepS, stepS)
  expect(before.rotationElapsedS).toBe((stepsPerSolarDay - 1) * stepS - 30)
  expect(after.rotationElapsedS).toBe(0)
  expect(after.orbitalElapsedS - before.orbitalElapsedS).toBeCloseTo(orbit.orbitalPeriodS / stepsPerOrbit, 8)
  expect(() => sampleSunlight(0, 900)).toThrow('paired stock time step')
  expect(() => sampleSunlight(451, stepS)).toThrow('paired stock time step')
})

it('uses the local solar minute even when midnight lands on an odd absolute step', () => {
  const stockCalendar = { ...seasonal.stockCalendar, startStep: 604, stepsPerSolarDay: 605 }
  const { sampleSunlight, orbit } = readSeasonalComparisonInput({ ...seasonal, stockCalendar }, digest, 10.2786)
  const { stepS, stepsPerOrbit } = stockCalendar
  expect([0, stepS, 2 * stepS].map(elapsedS => sampleSunlight(elapsedS, stepS).rotationElapsedS))
    .toEqual([604 * stepS, 0, 420])
  const orbitalMidnight = sampleSunlight((stepsPerOrbit - stockCalendar.startStep) * stepS, stepS)
  const beforeOrbitalMidnight = sampleSunlight((stepsPerOrbit - stockCalendar.startStep - 1) * stepS, stepS)
  expect(orbitalMidnight.orbitalElapsedS).toBe(0)
  expect(beforeOrbitalMidnight.orbitalElapsedS).toBeCloseTo(orbit.orbitalPeriodS * (stepsPerOrbit - 1) / stepsPerOrbit, 8)
})

/** Build the T21 mixed-surface fixture from the validated seasonal forcing. */
function createSeasonalProbe(input = seasonal) {
  const { grid } = createT21SpectralTables(seasonal.radiusM)
  const landMask = Array.from({ length: grid.points }, (_, point) => Number(point < grid.points / 2))
  const surfaceGeopotentialM2PerS2 = landMask.map(isLand => isLand * 1500)
  const gravityMPerS2 = 10.2786
  const sharedBoundary = { format: 'dreamulator-eps-t21-surface-v1', gravityMPerS2,
    latitudesDeg: grid.latitudesRad.map(value => value * 180 / Math.PI),
    longitudesDeg: grid.longitudesRad.map(value => value * 180 / Math.PI), landMask, surfaceGeopotentialM2PerS2,
    sha256: { mesh: digest, nativeMask: digest, nativeTopography: digest } }
  const model = createRadiationProbeModel('mixed-surface', false, false, false, 'warm-screen',
    { sharedBoundary, sharedBoundarySha256: digest, seasonalInput: input })
  return { model, grid, landMask }
}

it('initializes a seasonal run with the paired topography, distinct land and sea reservoirs, and dry air', () => {
  const { model, grid } = createSeasonalProbe()
  const state = model.initialState()
  const expectedPressurePa = seasonal.referencePressurePa * Math.exp(-750 / (287 * 288))
  const atmosphere = model.core.readGrid(state.atmosphere.dry)
  expect(atmosphere.surfacePressurePa[0]).toBeCloseTo(expectedPressurePa, 9)
  expect(atmosphere.surfacePressurePa[grid.points - 1]).toBe(atmosphere.surfacePressurePa[0])
  expect(state.atmosphere.moisture.mixingRatioKgPerKg.some(Boolean)).toBe(false)
  expect(state.elapsedS).toBe(0)
  expect(state.land?.temperatureK.every(layer => layer[0] === seasonal.initialLandTemperatureK)).toBe(true)
  expect(state.land?.soilWaterKgPerM2.some(Boolean)).toBe(false)
  expect(state.land?.snowWaterKgPerM2.some(Boolean)).toBe(false)
  expect(state.slabTemperatureK?.[grid.points - 1]).toBe(seasonal.initialSeaTemperatureK)
  expect(state.seaIce?.thicknessM.some(Boolean)).toBe(false)
})

it('applies scattering to all columns and open-ocean albedo only to open water on the first step', () => {
  const { model, landMask } = createSeasonalProbe()
  const baseline = model.step(model.initialState(), seasonal.stockCalendar.stepS)
  const unscattered = createSeasonalProbe({ ...seasonal, shortwaveRayleighSpectralScale: 0 }).model
  const brightOcean = createSeasonalProbe({ ...seasonal, openOceanAlbedo: 0.45 }).model
  const noScattering = unscattered.step(unscattered.initialState(), seasonal.stockCalendar.stepS)
  const brighter = brightOcean.step(brightOcean.initialState(), seasonal.stockCalendar.stepS)
  expect(noScattering.fields.outgoingLongwaveWPerM2).toEqual(baseline.fields.outgoingLongwaveWPerM2)
  expect(brighter.fields.outgoingLongwaveWPerM2).toEqual(baseline.fields.outgoingLongwaveWPerM2)
  for (const surface of [0, 1]) {
    expect(baseline.fields.absorbedSolarWPerM2.some((flux, point) => landMask[point] === surface
      && noScattering.fields.absorbedSolarWPerM2[point] > flux)).toBe(true)
  }
  expect(baseline.fields.absorbedSolarWPerM2.some((flux, point) => !landMask[point]
    && brighter.fields.absorbedSolarWPerM2[point] < flux)).toBe(true)
  expect(brighter.fields.absorbedSolarWPerM2.filter((_, point) => landMask[point]))
    .toEqual(baseline.fields.absorbedSolarWPerM2.filter((_, point) => landMask[point]))
})
