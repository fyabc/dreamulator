import { epsFrameTemperatureK } from '../../playground/epsLiveClimate'
import type { EpsPreviewFrame } from '../../playground/epsPreview'
import { makeTexture } from './layerBakes'
import { temperatureColor } from './utils/colorScales'
import type { MapMetadata, VoronoiCell } from './types'

export const epsPreviewWidth = 384
export const epsPreviewHeight = epsPreviewWidth / 2
export const epsOcean = new Float32Array(epsPreviewWidth * epsPreviewHeight)
export const epsOceanMetadata: MapMetadata = { planet_id: 'eps-aquaplanet', projection: 'equirectangular', width: epsPreviewWidth, height: epsPreviewHeight,
  elevation_min_m: -1, elevation_max_m: 1, sea_level_m: 0, voronoi_seed: null, voronoi_num_cells: 0 }

export function makeTemperatureRaster(data: EpsPreviewFrame, indices: Uint16Array) {
  const colors = new Uint8Array(epsPreviewWidth * epsPreviewHeight * 4)
  const values = epsFrameTemperatureK(data.frame)
  const palette = Array.from(values, value => temperatureColor(value - 273.15))
  for (let pixel = 0; pixel < indices.length; pixel++) {
    const offset = pixel * 4
    colors.set(palette[indices[pixel]], offset)
    colors[offset + 3] = 255
  }
  return makeTexture(colors, epsPreviewWidth, epsPreviewHeight, { nearestMag: true })
}

export function makeWindGlyphs({ live, frame }: EpsPreviewFrame): VoronoiCell[] {
  const { latitudeCentersDeg, longitudeCount, firstLongitudeDeg } = live.grid
  const temperatureK = epsFrameTemperatureK(frame)
  return Array.from({ length: frame.lowestLayerWindEastMs.length }, (_, index) => ({
    id: index, lat: latitudeCentersDeg[Math.floor(index / longitudeCount)],
    lon: ((firstLongitudeDeg + (index % longitudeCount) * 360 / longitudeCount + 180) % 360 + 360) % 360 - 180,
    temperature_C: temperatureK[index] - 273.15,
    wind_east_m_s: frame.lowestLayerWindEastMs[index], wind_north_m_s: frame.lowestLayerWindNorthMs[index],
    elevation: 0, moisture: 0, neighbors: [], plate_id: null, biome: null, province_id: null,
  }))
}
