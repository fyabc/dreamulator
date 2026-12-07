import type { createT21RadiativeAquaplanet } from './radiativeAquaplanet'
import { seaIceAtmosphereCovered } from './seaIce'

type Model = ReturnType<typeof createT21RadiativeAquaplanet>
type Fields = ReturnType<Model['step']>['fields']
type State = ReturnType<Model['initialState']>
type GridState = ReturnType<Model['core']['readGrid']>

const dayS = 86_400

type SurfaceDomain = 'land' | 'ocean'
const surfaceDomains: readonly SurfaceDomain[] = ['land', 'ocean']

/** Accumulate one model day of global and zonal fields for an aquaplanet run. */
export function createAquaplanetDailyProfiles(grid: Model['core']['transform']['grid'], landMask?: Uint8Array) {
  const longitudeCount = grid.longitudesRad.length
  const latitudeCount = grid.latitudesRad.length
  if (landMask && (landMask.length !== grid.points || landMask.some(value => value !== 0 && value !== 1))) {
    throw new RangeError('Climate land mask must cover the Gaussian grid')
  }
  const counts = { land: new Uint16Array(latitudeCount), ocean: new Uint16Array(latitudeCount).fill(longitudeCount) }
  landMask?.forEach((value, point) => {
    const latitude = Math.floor(point / longitudeCount)
    counts.land[latitude] += value
    counts.ocean[latitude] -= value
  })
  const domainSums: Record<SurfaceDomain, Record<string, Float64Array>> = { land: {}, ocean: {} }
  const surfaceSkin = new Float64Array(grid.points)
  const waterColumn = new Float64Array(grid.points)
  const specificHumidity = new Float64Array(grid.points)
  let layerSums: { temperatureK: Float64Array[]; specificHumidityKgPerKg: Float64Array[]; cloudFraction: Float64Array[] } | undefined
  const sums = {
    absorptionShortwaveWPerM2: new Float64Array(grid.latitudesRad.length),
    outgoingLongwaveWPerM2: new Float64Array(grid.latitudesRad.length),
    toaNetDownwardWPerM2: new Float64Array(grid.latitudesRad.length),
    surfaceNetDownwardWPerM2: new Float64Array(grid.latitudesRad.length),
    evaporationKgPerM2PerDay: new Float64Array(grid.latitudesRad.length),
    rainKgPerM2PerDay: new Float64Array(grid.latitudesRad.length),
    convectiveRainKgPerM2PerDay: new Float64Array(grid.latitudesRad.length),
    cloudCover: new Float64Array(grid.latitudesRad.length),
    lowestLayerTemperatureK: new Float64Array(grid.latitudesRad.length),
    surfaceSkinTemperatureK: new Float64Array(grid.latitudesRad.length),
    slabTemperatureK: new Float64Array(grid.latitudesRad.length),
    surfacePressurePa: new Float64Array(grid.latitudesRad.length),
    upperZonalWindMPerS: new Float64Array(grid.latitudesRad.length),
    precipitableWaterKgPerM2: new Float64Array(grid.latitudesRad.length),
  }
  let iceSums: { seaIceCover: Float64Array; seaIceThicknessM: Float64Array; seaIceVaporKgPerM2PerDay: Float64Array } | undefined
  let snowSums: { snowfallKgPerM2PerDay: Float64Array; seaIceSnowWaterKgPerM2: Float64Array } | undefined
  let includesIce: boolean | undefined
  let includesSnow: boolean | undefined
  let elapsedS = 0

  /** Add a grid field to the longitude mean of each latitude, weighted by the sample duration. */
  function accumulate(sum: Float64Array, field: Float64Array, factor: number) {
    if (field.length !== grid.points) throw new RangeError('Climate field does not cover the Gaussian grid')
    for (let latitude = 0; latitude < sum.length; latitude++) {
      let total = 0
      const end = (latitude + 1) * longitudeCount
      for (let point = end - longitudeCount; point < end; point++) total += field[point]
      if (!Number.isFinite(total)) throw new RangeError('Climate field contains nonfinite values')
      sum[latitude] += (total / longitudeCount) * factor
    }
  }

  /** Add separate masked land and ocean contributions to the daily surface totals. */
  function accumulateSurface(name: string, field: Float64Array, factor: number, domain?: SurfaceDomain) {
    if (!landMask) return
    if (field.length !== grid.points) throw new RangeError('Climate surface field does not cover the Gaussian grid')
    const land = domain === 'ocean' ? undefined : (domainSums.land[name] ??= new Float64Array(latitudeCount))
    const ocean = domain === 'land' ? undefined : (domainSums.ocean[name] ??= new Float64Array(latitudeCount))
    for (let latitude = 0; latitude < latitudeCount; latitude++) {
      let landTotal = 0
      let oceanTotal = 0
      const end = (latitude + 1) * longitudeCount
      for (let point = end - longitudeCount; point < end; point++) {
        if (landMask[point]) landTotal += field[point]
        else oceanTotal += field[point]
      }
      if (!Number.isFinite(landTotal) || !Number.isFinite(oceanTotal)) throw new RangeError('Climate surface field contains nonfinite values')
      if (land && counts.land[latitude]) land[latitude] += (landTotal / counts.land[latitude]) * factor
      if (ocean && counts.ocean[latitude]) ocean[latitude] += (oceanTotal / counts.ocean[latitude]) * factor
    }
  }

  /** Compute daily statistics for one surface domain with its own cell counts and area weights. */
  function finishSurface(domain: SurfaceDomain) {
    const cellCountByLatitude = Array.from(counts[domain])
    const weights = cellCountByLatitude.map((count, latitude) => count * grid.latitudeWeights[latitude] / (2 * longitudeCount))
    const areaFraction = weights.reduce((sum, weight) => sum + weight, 0)
    const entries = Object.entries(domainSums[domain])
    return { areaFraction, cellCountByLatitude,
      zonal: Object.fromEntries(entries.map(([name, values]) => [name, Array.from(values, (value, latitude) =>
        cellCountByLatitude[latitude] > 0 ? value : null)])),
      global: Object.fromEntries(entries.map(([name, values]) => [name, areaFraction > 0
        ? values.reduce((sum, value, latitude) => sum + value * weights[latitude], 0) / areaFraction : null])),
    }
  }

  return {
    /** Accumulate one model step and its diagnostic budgets in the current daily window. */
    add(fields: Fields, stepS: number, state: State, atmosphere: GridState) {
      if (!(Number.isInteger(stepS) && stepS > 0 && elapsedS + stepS <= dayS)) {
        throw new RangeError('Climate sample does not fit in the daily window')
      }
      if (!fields.cloudCover || !fields.layerCloudFraction || !fields.convectiveRainfallKgPerM2) {
        throw new Error('Missing cloud or convective rain fields')
      }
      const { layers, surfacePressurePa } = atmosphere
      const { dryAirMassKgPerM2, mixingRatioKgPerKg } = state.atmosphere.moisture
      const lowest = layers[layers.length - 1]
      const upper = layers[2]
      if (!state.slabTemperatureK || !lowest || Math.abs(lowest.sigma - 0.95) > 1e-14 || upper?.sigma !== 0.25) {
        throw new Error('Climate profiles require a slab and diagnostic levels at sigma 0.95 and 0.25')
      }
      if (Boolean(landMask) !== Boolean(state.land) || (state.land && !fields.runoffKgPerM2)) {
        throw new Error('Mixed climate profiles require matching land state and runoff')
      }
      if (includesIce !== undefined && includesIce !== (state.seaIce !== undefined)) {
        throw new Error('Sea ice configuration changed within a climate window')
      }
      if (dryAirMassKgPerM2.length !== grid.points * layers.length || mixingRatioKgPerKg.length !== dryAirMassKgPerM2.length
        || fields.layerCloudFraction.length !== layers.length) {
        throw new RangeError('Climate profiles do not cover every layer of the Gaussian grid')
      }
      if (state.seaIce && !fields.iceVaporToAtmosphereKgPerM2) throw new Error('Missing sea ice vapor flux')
      includesIce = state.seaIce !== undefined
      if (includesSnow !== undefined && includesSnow !== (fields.snowfallKgPerM2 !== undefined)) {
        throw new Error('Snow configuration changed within a climate window')
      }
      includesSnow = fields.snowfallKgPerM2 !== undefined
      const timeWeight = stepS / dayS
      accumulate(sums.absorptionShortwaveWPerM2, fields.absorbedSolarWPerM2, timeWeight)
      accumulate(sums.outgoingLongwaveWPerM2, fields.outgoingLongwaveWPerM2, timeWeight)
      accumulate(sums.toaNetDownwardWPerM2, fields.topNetWPerM2, timeWeight)
      accumulate(sums.surfaceNetDownwardWPerM2, fields.surfaceNetWPerM2, timeWeight)
      accumulate(sums.evaporationKgPerM2PerDay, fields.evaporationKgPerM2, 1)
      accumulate(sums.rainKgPerM2PerDay, fields.rainfallKgPerM2, 1)
      accumulate(sums.convectiveRainKgPerM2PerDay, fields.convectiveRainfallKgPerM2, 1)
      accumulate(sums.cloudCover, fields.cloudCover, timeWeight)
      accumulate(sums.lowestLayerTemperatureK, lowest.temperatureK, timeWeight)
      const oceanSkin = state.seaIce?.skinTemperatureK ?? state.slabTemperatureK
      const landSkin = state.land?.temperatureK[0]
      if (landMask && landSkin) {
        surfaceSkin.set(oceanSkin)
        landMask.forEach((value, point) => { if (value) surfaceSkin[point] = landSkin[point] })
      }
      accumulate(sums.surfaceSkinTemperatureK, landMask ? surfaceSkin : oceanSkin, timeWeight)
      accumulate(sums.slabTemperatureK, state.slabTemperatureK, timeWeight)
      accumulate(sums.surfacePressurePa, surfacePressurePa, timeWeight)
      accumulate(sums.upperZonalWindMPerS, upper.windMPerS.east, timeWeight)
      /** Allocate a zonal accumulator for each level of a layered field. */
      const emptyLayers = () => layers.map(() => new Float64Array(grid.latitudesRad.length))
      layerSums ??= { temperatureK: emptyLayers(), specificHumidityKgPerKg: emptyLayers(), cloudFraction: emptyLayers() }
      waterColumn.fill(0)
      for (const [layer, atmosphericLayer] of layers.entries()) {
        const offset = layer * grid.points
        for (let point = 0; point < grid.points; point++) {
          const ratio = mixingRatioKgPerKg[offset + point]
          waterColumn[point] += dryAirMassKgPerM2[offset + point] * ratio
          specificHumidity[point] = ratio / (1 + ratio)
        }
        accumulate(layerSums.temperatureK[layer], atmosphericLayer.temperatureK, timeWeight)
        accumulate(layerSums.specificHumidityKgPerKg[layer], specificHumidity, timeWeight)
        accumulate(layerSums.cloudFraction[layer], fields.layerCloudFraction[layer], timeWeight)
      }
      accumulate(sums.precipitableWaterKgPerM2, waterColumn, timeWeight)
      if (landMask && state.land && fields.runoffKgPerM2) {
        accumulateSurface('absorptionShortwaveWPerM2', fields.absorbedSolarWPerM2, timeWeight)
        accumulateSurface('outgoingLongwaveWPerM2', fields.outgoingLongwaveWPerM2, timeWeight)
        accumulateSurface('toaNetDownwardWPerM2', fields.topNetWPerM2, timeWeight)
        accumulateSurface('surfaceNetDownwardWPerM2', fields.surfaceNetWPerM2, timeWeight)
        accumulateSurface('evaporationKgPerM2PerDay', fields.evaporationKgPerM2, 1)
        accumulateSurface('rainKgPerM2PerDay', fields.rainfallKgPerM2, 1)
        accumulateSurface('convectiveRainKgPerM2PerDay', fields.convectiveRainfallKgPerM2, 1)
        accumulateSurface('cloudCover', fields.cloudCover, timeWeight)
        accumulateSurface('lowestLayerTemperatureK', lowest.temperatureK, timeWeight)
        accumulateSurface('surfaceSkinTemperatureK', surfaceSkin, timeWeight)
        accumulateSurface('precipitableWaterKgPerM2', waterColumn, timeWeight)
        accumulateSurface('slabTemperatureK', state.slabTemperatureK, timeWeight, 'ocean')
        accumulateSurface('soilWaterKgPerM2', state.land.soilWaterKgPerM2, timeWeight, 'land')
        accumulateSurface('snowWaterKgPerM2', state.land.snowWaterKgPerM2, timeWeight, 'land')
        accumulateSurface('runoffKgPerM2PerDay', fields.runoffKgPerM2, 1, 'land')
      }
      if (state.seaIce && fields.iceVaporToAtmosphereKgPerM2) {
        iceSums ??= { seaIceCover: new Float64Array(grid.latitudesRad.length), seaIceThicknessM: new Float64Array(grid.latitudesRad.length),
          seaIceVaporKgPerM2PerDay: new Float64Array(grid.latitudesRad.length) }
        const iceCover = state.seaIce.concentration.map(value => Number(seaIceAtmosphereCovered(value)))
        accumulate(iceSums.seaIceCover, iceCover, timeWeight)
        accumulate(iceSums.seaIceThicknessM, state.seaIce.thicknessM, timeWeight)
        accumulate(iceSums.seaIceVaporKgPerM2PerDay, fields.iceVaporToAtmosphereKgPerM2, 1)
        accumulateSurface('seaIceCover', iceCover, timeWeight, 'ocean')
        accumulateSurface('seaIceThicknessM', state.seaIce.thicknessM, timeWeight, 'ocean')
        accumulateSurface('seaIceVaporKgPerM2PerDay', fields.iceVaporToAtmosphereKgPerM2, 1, 'ocean')
      }
      if (fields.snowfallKgPerM2) {
        if (!state.seaIce) throw new Error('Snow profiles require a surface snow reservoir')
        snowSums ??= { snowfallKgPerM2PerDay: new Float64Array(grid.latitudesRad.length),
          seaIceSnowWaterKgPerM2: new Float64Array(grid.latitudesRad.length) }
        accumulate(snowSums.snowfallKgPerM2PerDay, fields.snowfallKgPerM2, 1)
        accumulate(snowSums.seaIceSnowWaterKgPerM2, state.seaIce.snowWaterKgPerM2, timeWeight)
        accumulateSurface('snowfallKgPerM2PerDay', fields.snowfallKgPerM2, 1)
        accumulateSurface('seaIceSnowWaterKgPerM2', state.seaIce.snowWaterKgPerM2, timeWeight, 'ocean')
      }
      elapsedS += stepS
    },
    /** Emit the averages and budgets once a complete model day has been accumulated. */
    finish() {
      if (elapsedS !== dayS || !layerSums) throw new Error('Climate profiles require a complete model day')
      const zonal = { ...sums, ...iceSums, ...snowSums }
      const oceanOnly = new Set(['slabTemperatureK', 'seaIceCover', 'seaIceThicknessM', 'seaIceVaporKgPerM2PerDay', 'seaIceSnowWaterKgPerM2'])
      return {
        zonal: Object.fromEntries(Object.entries(zonal).filter(([name]) => !landMask || !oceanOnly.has(name))
          .map(([name, values]) => [name, Array.from(values)])),
        zonalLayers: Object.fromEntries(Object.entries(layerSums).map(([name, layers]) => [name, layers.map(layer => Array.from(layer))])),
        ...(landMask ? { bySurface: Object.fromEntries(surfaceDomains.map(domain => [domain, finishSurface(domain)])) } : {}),
      }
    },
  }
}
