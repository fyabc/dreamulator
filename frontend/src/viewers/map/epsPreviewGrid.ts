import { DataTexture, FloatType, RedFormat, RGFormat } from 'three'
import { epsFrameTemperatureK } from '../../playground/epsLiveClimate'
import type { EpsLiveGrid } from '../../playground/epsLiveClimate'
import type { EpsMapFrame } from '../../playground/epsPreview'
import { makeTexture } from './layerBakes'
import { epsGaussianRows, epsSmoothHeight } from './epsElevation'
import { sequentialColor } from './utils/colorScales'
import { scalarScale, scalarColor, type ScalarScale } from './scalarLayers'
import type { MapMetadata, VoronoiCell } from './types'

export const epsPreviewWidth = 384
export const epsPreviewHeight = epsPreviewWidth / 2
export const epsOcean = new Float32Array(epsPreviewWidth * epsPreviewHeight)
export const epsOceanMetadata: MapMetadata = { planet_id: 'eps-aquaplanet', projection: 'equirectangular', width: epsPreviewWidth, height: epsPreviewHeight,
  elevation_min_m: -1, elevation_max_m: 1, sea_level_m: 0, voronoi_seed: null, voronoi_num_cells: 0 }

/** Expand colours on the Gaussian mesh into the viewers' shared equirectangular texture. */
function makeEpsRaster(indices: Uint16Array, palette: [number, number, number][]) {
  const colors = new Uint8Array(epsPreviewWidth * epsPreviewHeight * 4)
  for (let pixel = 0; pixel < indices.length; pixel++) {
    const offset = pixel * 4
    colors.set(palette[indices[pixel]], offset)
    colors[offset + 3] = 255
  }
  return makeTexture(colors, epsPreviewWidth, epsPreviewHeight, { nearestMag: true })
}

export function makeTemperatureRaster(data: EpsMapFrame, indices: Uint16Array) {
  return makeEpsGridRaster(epsFrameTemperatureK(data.frame), indices, scalarScale('temperature', false), -273.15)
}

/** Colour the model values in the same units and range as the legend. */
export function makeEpsGridRaster(values: Float32Array, indices: Uint16Array, scale: ScalarScale, offset: number) {
  return makeEpsRaster(indices, Array.from(values, value => scalarColor(scale, value + offset)))
}

export interface EpsSmoothGrid {
  rows: DataTexture
  rowCoordinates: Float32Array
  columns: number
  latitudes: number
  firstLongitudeTurns: number
}

/** Map each output latitude to a fractional row in the nonuniform Gaussian grid. */
export function makeEpsSmoothGrid(grid: EpsLiveGrid): EpsSmoothGrid {
  const latitudes = grid.latitudeCentersDeg
  const rowCoordinates = epsGaussianRows(grid, epsSmoothHeight)
  const rows = new DataTexture(rowCoordinates, 1, epsSmoothHeight, RedFormat, FloatType)
  rows.needsUpdate = true
  return { rows, rowCoordinates, columns: grid.longitudeCount, latitudes: latitudes.length, firstLongitudeTurns: grid.firstLongitudeDeg / 360 }
}

const paletteSize = 512

/** The shader looks up colours after interpolating the scalar field. */
export function makeEpsSmoothPalette(scale: ScalarScale) {
  const colors = new Uint8Array(paletteSize * 4)
  for (let i = 0; i < paletteSize; i++) {
    colors.set(sequentialColor(i / (paletteSize - 1), scale.stops), i * 4)
    colors[i * 4 + 3] = 255
  }
  return makeTexture(colors, paletteSize, 1, { nearestMin: false })
}

/** Upload only one value per model cell on each frame. */
export function makeEpsSmoothField(field: Float32Array, grid: EpsSmoothGrid, scale: ScalarScale,
  offset: number, lapse: Float32Array | null) {
  const span = scale.max - scale.min
  const values = Float32Array.from(field, value => (value + offset - scale.min) / span)
  const data = lapse ? new Float32Array(values.length * 2) : values
  if (lapse) for (let i = 0; i < values.length; i++) {
    data[i * 2] = values[i]
    data[i * 2 + 1] = lapse[i] / span
  }
  const texture = new DataTexture(data, grid.columns, grid.latitudes, lapse ? RGFormat : RedFormat, FloatType)
  texture.needsUpdate = true
  return texture
}

export function makeWindGlyphs({ live, frame }: EpsMapFrame): VoronoiCell[] {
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
