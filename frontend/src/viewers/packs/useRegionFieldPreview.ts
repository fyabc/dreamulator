import { useEffect, useState } from 'react'
import type { ElevationRaster } from './elevationRaster'
import { regionFields, type RegionFieldLayer } from './regionPackLayers'
import {
  generateAdaptiveTerrainScale, PRECIP_SCALE, PRECIP_TOTAL_LIMIT_MM, sequentialColor,
  TEMPERATURE_LIMIT_C, TEMPERATURE_SCALE, type ColorStop,
} from '../map/utils/colorScales'

const hexStops = (colors: readonly string[]): ColorStop[] => colors.map((color, index) => ({
  value: index / (colors.length - 1),
  color: [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16)) as [number, number, number],
}))

/** Colour fraction of a condition value, matching the global map's scales. */
function fieldFraction(layer: RegionFieldLayer, value: number, min: number, max: number) {
  if (layer === 'terrain') return (value - min) / (max - min || 1)
  if (layer === 'temperature') return (value / TEMPERATURE_LIMIT_C + 1) / 2
  if (layer === 'precipitation') return Math.log1p(Math.max(0, value)) / Math.log1p(PRECIP_TOTAL_LIMIT_MM)
  const [lo, hi] = regionFields[layer].range
  return (value - lo) / (hi - lo || 1)
}

/** Elevation range and datum of the base map; condition terrain must reuse it
 *  so the frame and its surround share one hypsometric scale. */
export interface FieldPalette { min: number; max: number; sea: number }

export function useRegionFieldPreview(raster: ElevationRaster | undefined, layer: RegionFieldLayer | undefined, palette?: FieldPalette) {
  const [preview, setPreview] = useState<{ raster: ElevationRaster; layer: RegionFieldLayer; url: string; pixelated: true }>()
  useEffect(() => {
    if (!raster || !layer) return
    let min = Infinity
    let max = -Infinity
    for (const value of raster.values) {
      if (!Number.isFinite(value)) continue
      if (value < min) min = value
      if (value > max) max = value
    }
    if (!Number.isFinite(min)) return
    const lo = palette?.min ?? min
    const hi = palette?.max ?? max
    const sea = palette?.sea ?? 0
    const lut = layer === 'terrain' ? generateAdaptiveTerrainScale(lo, hi, sea) : null
    const lutSize = lut ? lut.length / 4 : 0
    const stops = layer === 'temperature' ? TEMPERATURE_SCALE
      : layer === 'precipitation' ? PRECIP_SCALE : hexStops(regionFields[layer].colors)
    const canvas = document.createElement('canvas')
    canvas.width = raster.width
    canvas.height = raster.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const image = ctx.createImageData(raster.width, raster.height)
    for (let index = 0; index < raster.values.length; index++) {
      const value = raster.values[index]
      if (!Number.isFinite(value)) continue
      const fraction = Math.max(0, Math.min(1, fieldFraction(layer, value, lo, hi)))
      const rgb = lut
        ? [0, 1, 2].map(channel => lut[Math.round(fraction * (lutSize - 1)) * 4 + channel])
        : sequentialColor(fraction, stops)
      for (let component = 0; component < 3; component++) image.data[index * 4 + component] = rgb[component]
      image.data[index * 4 + 3] = 255
    }
    ctx.putImageData(image, 0, 0)
    let url: string | undefined
    let cancelled = false
    canvas.toBlob(blob => {
      if (!blob || cancelled) return
      url = URL.createObjectURL(blob)
      setPreview({ raster, layer, url, pixelated: true })
    })
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [raster, layer, palette?.min, palette?.max, palette?.sea])
  return preview && preview.raster === raster && preview.layer === layer ? preview : null
}
