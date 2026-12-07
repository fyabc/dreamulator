import { expect, it } from 'vitest'
import { createAquaplanetDailyProfiles } from './aquaplanetClimate'
import { createT21DryCore } from './dryCore'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { createRadiationProbeModel } from './radiativeAquaplanetProbe'
import { seawaterFreezingTemperatureK } from './seaIce'

it('integrates water amounts but averages radiation and cloud cover over the complete day', () => {
  const { grid } = createT21DryCore(HELD_SUAREZ_CONFIG).transform
  const profiles = createAquaplanetDailyProfiles(grid)
  /** Build a spatially uniform grid sample for the averaging check. */
  const constant = (value: number) => new Float64Array(grid.points).fill(value)
  const rain = Float64Array.from({ length: grid.points }, (_, point) => point < grid.longitudesRad.length ? 4 : 2)
  const fields = { rainfallKgPerM2: rain, convectiveRainfallKgPerM2: constant(1), evaporationKgPerM2: constant(0.5),
    absorbedSolarWPerM2: constant(300), outgoingLongwaveWPerM2: constant(200), topNetWPerM2: constant(100), cloudCover: constant(0.2),
    surfaceNetWPerM2: constant(40),
    layerCloudFraction: Array.from({ length: 10 }, (_, layer) => constant(layer === 9 ? 0.2 : 0)),
    iceVaporToAtmosphereKgPerM2: constant(0.125), snowfallKgPerM2: constant(0.5) }
  const model = createRadiationProbeModel('cold-sea-ice')
  const state = model.initialState()
  const atmosphere = model.core.readGrid(state.atmosphere.dry)
  state.atmosphere.moisture.dryAirMassKgPerM2.fill(1000)
  state.atmosphere.moisture.mixingRatioKgPerKg.fill(0.001)
  atmosphere.layers[2].windMPerS.east.fill(8)
  atmosphere.layers[9].temperatureK.fill(200)
  state.seaIce!.skinTemperatureK.fill(250)
  state.seaIce!.thicknessM.fill(0.2)
  state.seaIce!.concentration.fill(0.6)
  state.seaIce!.snowWaterKgPerM2.fill(4)
  profiles.add(fields, 21_600, state, atmosphere)
  expect(() => profiles.finish()).toThrow('complete model day')
  state.atmosphere.moisture.mixingRatioKgPerKg.fill(0.003)
  atmosphere.layers[2].windMPerS.east.fill(-4)
  atmosphere.layers[9].temperatureK.fill(240)
  state.seaIce!.skinTemperatureK.fill(seawaterFreezingTemperatureK)
  state.seaIce!.thicknessM.fill(0.05)
  state.seaIce!.concentration.fill(0.4)
  state.seaIce!.snowWaterKgPerM2.fill(0)
  profiles.add({ ...fields, absorbedSolarWPerM2: constant(200), topNetWPerM2: constant(0), cloudCover: constant(0.4),
    layerCloudFraction: Array.from({ length: 10 }, (_, layer) => constant(layer === 9 ? 0.4 : 0)),
    iceVaporToAtmosphereKgPerM2: constant(0), snowfallKgPerM2: constant(0) },
    64_800, state, atmosphere)
  const { zonal: report, zonalLayers } = profiles.finish()
  expect(report.absorptionShortwaveWPerM2[0]).toBe(225)
  expect(report.toaNetDownwardWPerM2[0]).toBe(25)
  expect(report.surfaceNetDownwardWPerM2[0]).toBe(40)
  expect(report.cloudCover[0]).toBeCloseTo(0.35, 13)
  expect(report.rainKgPerM2PerDay.slice(0, 2)).toEqual([8, 4])
  expect(report.convectiveRainKgPerM2PerDay[0]).toBe(2)
  expect(report.evaporationKgPerM2PerDay[0]).toBe(1)
  expect(report.precipitableWaterKgPerM2[0]).toBe(25)
  expect(report.lowestLayerTemperatureK[0]).toBe(230)
  expect(report.upperZonalWindMPerS[0]).toBe(-1)
  expect(report.surfaceSkinTemperatureK[0]).toBe(0.25 * 250 + 0.75 * seawaterFreezingTemperatureK)
  expect(report.slabTemperatureK[0]).toBe(seawaterFreezingTemperatureK)
  expect(report.seaIceCover[0]).toBe(0.25)
  expect(report.seaIceThicknessM[0]).toBeCloseTo(0.0875, 12)
  expect(report.seaIceVaporKgPerM2PerDay[0]).toBe(0.125)
  expect(report.snowfallKgPerM2PerDay[0]).toBe(0.5)
  expect(report.seaIceSnowWaterKgPerM2[0]).toBe(1)
  expect(zonalLayers.temperatureK[9][0]).toBe(report.lowestLayerTemperatureK[0])
  expect(zonalLayers.cloudFraction[9][0]).toBeCloseTo(0.35, 13)
  expect(zonalLayers.cloudFraction[0][0]).toBe(0)
  expect(zonalLayers.specificHumidityKgPerKg[9][0]).toBeCloseTo(0.25 * 0.001 / 1.001 + 0.75 * 0.003 / 1.003, 13)
  expect(() => profiles.add(fields, 900, state, atmosphere)).toThrow('does not fit')
})

it('weights land and ocean only by their own area and does not invent missing latitudes', () => {
  const { grid, areaMean } = createT21DryCore(HELD_SUAREZ_CONFIG).transform
  const longitudeCount = grid.longitudesRad.length
  const landMask = Uint8Array.from({ length: grid.points }, (_, point) => Number(point <= longitudeCount))
  const profiles = createAquaplanetDailyProfiles(grid, landMask)
  /** Build a uniform field for the mixed-surface diagnostic. */
  const constant = (value: number) => new Float64Array(grid.points).fill(value)
  /** Assign separate values to land and ocean grid points. */
  const split = (land: number, ocean: number) => Float64Array.from(landMask, value => value ? land : ocean)
  const model = createRadiationProbeModel('cumulus-convection', true, true, true, 'warm-screen', {
    land: { mask: landMask, initialTemperatureK: 275, initialSoilWaterKgPerM2: 30 },
  })
  const state = model.initialState()
  const atmosphere = model.core.readGrid(state.atmosphere.dry)
  state.slabTemperatureK!.set(split(900, 285))
  state.seaIce!.skinTemperatureK.set(split(900, 280))
  const fields = { rainfallKgPerM2: split(3, 1), convectiveRainfallKgPerM2: constant(0), evaporationKgPerM2: constant(0),
    absorbedSolarWPerM2: constant(200), outgoingLongwaveWPerM2: constant(210), topNetWPerM2: constant(-10), cloudCover: constant(0.2),
    surfaceNetWPerM2: constant(30), layerCloudFraction: Array.from({ length: 10 }, () => constant(0)),
    iceVaporToAtmosphereKgPerM2: constant(0), snowfallKgPerM2: constant(0), runoffKgPerM2: split(1.5, 0) }
  profiles.add(fields, 43_200, state, atmosphere)
  profiles.add(fields, 43_200, state, atmosphere)
  const { bySurface, zonal } = profiles.finish()
  const { land, ocean } = bySurface!
  expect(land.areaFraction).toBeCloseTo(areaMean(Float64Array.from(landMask)), 14)
  expect(land.areaFraction + ocean.areaFraction).toBeCloseTo(1, 14)
  expect(land.zonal.rainKgPerM2PerDay.slice(0, 3)).toEqual([6, 6, null])
  expect(ocean.zonal.rainKgPerM2PerDay.slice(0, 3)).toEqual([null, 2, 2])
  expect(land.global.runoffKgPerM2PerDay).toBeCloseTo(3, 13)
  expect(land.global.surfaceSkinTemperatureK).toBeCloseTo(275, 12)
  expect(ocean.global.surfaceSkinTemperatureK).toBeCloseTo(280, 12)
  expect(ocean.global.slabTemperatureK).toBeCloseTo(285, 12)
  expect(land.global.slabTemperatureK).toBeUndefined()
  expect(zonal.slabTemperatureK).toBeUndefined()
  expect(zonal.surfaceSkinTemperatureK.slice(0, 3)).toEqual([275, (275 + (longitudeCount - 1) * 280) / longitudeCount, 280])
})
