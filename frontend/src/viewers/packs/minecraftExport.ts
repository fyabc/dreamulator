import type { CityCatalogEntry, CityPlan } from '../../api/city'
import type { Sheet } from './regionSheet'
import { regionPoint } from './regionExport'
import { interpolate } from './elevationRaster'
import type { PackWindow } from './packCoords'
import type { RegionJob } from './regionExport'
import type { TerrainConditionSnapshot } from './terrainConditions'

export const blockSizes = [256, 512, 1024]

export interface MinecraftSource {
  climate?: TerrainConditionSnapshot['climate']
  climateSize?: [number, number]
  climateFrame?: PackWindow
  pending?: boolean
  widths?: number[]
  levels?: Float32Array
  spacing?: number
  tier?: string
  revision?: string
}

export type MinecraftJob = Pick<RegionJob, 'frame' | 'origin' | 'palette' | 'size' | 'elevation' | 'masks' | 'rivers' | 'runtime'> & {
  source: MinecraftSource
  climate: boolean
  water: boolean
  trees: boolean
  exaggeration: number
}
export type MinecraftReply =
  | { status: 'loading' | 'terrain' | 'packing' }
  | { status: 'error'; reason?: 'height' | 'empty' }
  | { status: 'chunks'; percent: number }
  | { status: 'done'; file: Blob; preview: Blob; scale: number; spawn: number[] }

export function blockDimensions(frame: PackWindow, size: number) {
  const { extentKmX: x, extentKmY: y } = frame
  const blocks = (span: number) => Math.round(size * span / Math.max(x, y) / 16) * 16
  const width = blocks(x), height = blocks(y)
  return { width, height, dx: 1000 * x / width, dy: 1000 * y / height }
}

// The context is a larger, concentric map. Sampling its full extent would move
// the climate zones relative to the coast. TD inputs already use sea-level °C.
export function climatePlanes(source: MinecraftSource, frame: PackWindow, width: number, height: number) {
  const { climate, climateSize, climateFrame: grid } = source
  if (!climate || !climateSize || !grid || grid.centerLat !== frame.centerLat ||
      grid.centerLon !== frame.centerLon || grid.projection !== frame.projection ||
      grid.extentKmX < frame.extentKmX || grid.extentKmY < frame.extentKmY) throw new Error('Unregistered climate')
  const [cols, rows] = climateSize
  const sample = (samples: number[]) => {
    if (samples.length !== cols * rows) throw new Error('Invalid climate plane')
    const raster = { width: cols, height: rows, values: Float32Array.from(samples) }
    const x = frame.extentKmX / grid.extentKmX * cols / width
    const y = frame.extentKmY / grid.extentKmY * rows / height
    return Float32Array.from({ length: width * height }, (_, i) =>
      interpolate(raster, (cols - 1) / 2 + (i % width + .5 - width / 2) * x,
        (rows - 1) / 2 + (Math.floor(i / width) + .5 - height / 2) * y))
  }
  return { temperature: sample(climate.temperature_mean_c), rain: sample(climate.precipitation_total_mm) }
}


export interface CityCut {
  plan: CityPlan
  sheet: Sheet
  key: string
}

export interface CityJob extends CityCut {
  runtime: string
  size: number
  east: number
  north: number
  trees: boolean
  origin: MinecraftJob['origin']
}

export function inFrame(entry: CityCatalogEntry, frame?: PackWindow) {
  if (!entry.anchor) return false
  if (!frame) return true
  const { x, y } = regionPoint(entry.anchor, frame, 1, 1)
  return x >= 0 && x <= 1 && y >= 0 && y <= 1
}

export function cityPitch(sheet: Sheet) {
  return { dx: 1000 * sheet.frame.extentKmX / sheet.raster.width,
    dy: 1000 * sheet.frame.extentKmY / sheet.raster.height }
}

// Anchor pixels are sample centres. Never stretch a cut past a registered sample.
export function cityCentre({ plan, sheet }: CityCut, size: number, east = 0, north = 0) {
  const { dx, dy } = cityPitch(sheet)
  const [a,b] = plan.anchor.pixel!
  const half = size / 2
  const left = Math.ceil(half - a*dx), right = Math.floor((sheet.raster.width-1-a)*dx - half)
  const bottom = Math.ceil(half - (sheet.raster.height-1-b)*dy), top = Math.floor(b*dy - half)
  if (right < left || top < bottom) return null
  return { east: Math.round(Math.max(left, Math.min(right, east))),
    north: Math.round(Math.max(bottom, Math.min(top, north))) }
}
