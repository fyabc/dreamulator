import { expect, it } from 'vitest'
import { iceAlbedosUnderStellarSpectrum } from './orogenAlbedo.ts'
import { solveOrogenCirculation } from './orogenCirculation.ts'
import { co2RadiativeForcingWm2 } from './orogenGreenhouse.ts'
import { dailySolarWm2, earthOrogenPlanet, orogenEquinoxMonth, resolveOrogenPlanet, seasonSolarPosition } from './orogenPlanet.ts'
import { solveOrogenTemperature } from './orogenTemperature.ts'

it('keeps the circular reference orbit and its polar day and night', () => {
  const tilt = 23.44 * Math.PI / 180
  const equinox = seasonSolarPosition(earthOrogenPlanet, tilt, orogenEquinoxMonth)
  expect(equinox.declination).toBe(0)
  expect(dailySolarWm2(0, equinox)).toBeCloseTo(1361 / Math.PI, 12)
  const solstice = seasonSolarPosition(earthOrogenPlanet, tilt, orogenEquinoxMonth + 3)
  expect(dailySolarWm2(Math.PI / 2, solstice)).toBeCloseTo(1361 * Math.sin(tilt), 12)
  expect(dailySolarWm2(-Math.PI / 2, solstice)).toBeCloseTo(0, 12)
})

it('uses inverse-square irradiance and anchors different periapsis longitudes to the spring equinox', () => {
  const eccentricity = 0.2
  const irradiance = 1000
  const planet = resolveOrogenPlanet({ eccentricity, fluxAtSemimajorAxisWm2: irradiance })
  expect(seasonSolarPosition(planet, 0.4, orogenEquinoxMonth).irradianceWm2)
    .toBeCloseTo(irradiance / (1 - eccentricity) ** 2, 10)
  expect(seasonSolarPosition(planet, 0.4, orogenEquinoxMonth + 6).irradianceWm2)
    .toBeCloseTo(irradiance / (1 + eccentricity) ** 2, 10)
  const offset = resolveOrogenPlanet({ ...planet, periapsisSolarLongitudeDeg: 90 })
  const equinox = seasonSolarPosition(offset, 0.4, orogenEquinoxMonth)
  expect(equinox.declination).toBeCloseTo(0, 14)
  expect(equinox.irradianceWm2).toBeCloseTo(irradiance / (1 - eccentricity ** 2) ** 2, 10)
  expect(resolveOrogenPlanet({}).eccentricity).toBe(0)
  expect(() => resolveOrogenPlanet({ eccentricity: 1 })).toThrow(RangeError)
})

it('passes the orbital duration to thermal storage and the planet pressure and rotation to circulation', () => {
  const columns = 24
  const rows = columns / 2
  const points = columns * rows
  const input = {
    columns, obliquityDeg: 23.44, landFraction: new Float64Array(points),
    meanLandHeightKm: new Float64Array(points), snowIce: false,
  }
  const year = solveOrogenTemperature(input)
  const shortYear = solveOrogenTemperature({ ...input, planet: { orbitalPeriodS: 8_640_000 } })
  const seasonalAmplitude = (result: typeof year) => Math.hypot(
    result.state.cycle.annual.cosineC[0], result.state.cycle.annual.sineC[0],
  )
  expect(seasonalAmplitude(shortYear)).toBeLessThan(seasonalAmplitude(year))

  const weather = { ...input, monthlyNearSurfaceC: year.monthlyNearSurfaceC }
  const earth = solveOrogenCirculation(weather)
  const lowPressure = solveOrogenCirculation({ ...weather, planet: { meanSeaLevelPressureHpa: 960 } })
  expect(earth.pressureHpa[0] - lowPressure.pressureHpa[0]).toBeCloseTo(51, 12)
  const slow = solveOrogenCirculation({ ...weather, planet: { rotationRadPerS: earthOrogenPlanet.rotationRadPerS / 2 } })
  expect(slow.belts[0].northHighDeg).toBeGreaterThan(earth.belts[0].northHighDeg)
})

it('converts partial pressure with the total pressure and gives 3.71 W/m² for doubled CO₂', () => {
  expect(co2RadiativeForcingWm2(0.000362, 1000)).toBe(0)
  expect(co2RadiativeForcingWm2(0.000724, 2000)).toBe(0)
  expect(co2RadiativeForcingWm2(0.000724, 1000)).toBeCloseTo(3.71, 2)
  expect(co2RadiativeForcingWm2(0.000181, 1000)).toBeCloseTo(-3.71, 2)
  expect(() => co2RadiativeForcingWm2(0, 1000)).toThrow(RangeError)
  expect(() => co2RadiativeForcingWm2(1.1, 1000)).toThrow(RangeError)
})

it('preserves solar snow and ice albedos and matches the established two-band ice weights for a redder spectrum', () => {
  expect(iceAlbedosUnderStellarSpectrum(5772)).toEqual({ seasonalSnow: 0.325, denseIce: 0.60 })
  const albedo = iceAlbedosUnderStellarSpectrum(4365)
  expect(albedo.seasonalSnow).toBeCloseTo(0.30332818309119614, 13)
  expect(albedo.denseIce).toBeCloseTo(0.5252128102943399, 13)
  expect(iceAlbedosUnderStellarSpectrum(3300).denseIce).toBeLessThan(albedo.denseIce)
  expect(() => resolveOrogenPlanet({ stellarTemperatureK: 0 })).toThrow(RangeError)
})

it('applies the converted CO₂ forcing through the same temperature path as a prescribed flux', () => {
  const columns = 24
  const points = columns * columns / 2
  const input = {
    columns, obliquityDeg: 23.44, landFraction: new Float64Array(points),
    meanLandHeightKm: new Float64Array(points), snowIce: false,
    planet: { meanSeaLevelPressureHpa: 1000 },
  }
  const baseline = solveOrogenTemperature(input)
  const reference = solveOrogenTemperature({ ...input, pco2Bar: 0.000362 })
  const doubled = solveOrogenTemperature({ ...input, pco2Bar: 0.000724 })
  const prescribed = solveOrogenTemperature({ ...input, greenhouseWm2: 5.35 * Math.log(2) })
  const override = solveOrogenTemperature({ ...input, pco2Bar: 0.000724, greenhouseWm2: 0 })
  expect(reference.monthlyNearSurfaceC).toEqual(baseline.monthlyNearSurfaceC)
  expect(doubled.monthlyNearSurfaceC).toEqual(prescribed.monthlyNearSurfaceC)
  expect(doubled.monthlyNearSurfaceC[0]).toBeGreaterThan(baseline.monthlyNearSurfaceC[0])
  expect(override.monthlyNearSurfaceC).toEqual(baseline.monthlyNearSurfaceC)
})
