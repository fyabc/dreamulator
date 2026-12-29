import catalog from '@dreamulator/layer-export'
import type { SettlementRecord } from '../../api/settlements'
import type { WaterMode } from '../../api/terrainWater'
import type { ElevationRaster } from './elevationRaster'
import type { FieldPalette } from './useRegionFieldPreview'
import { lonLatToKm, type PackWindow } from './packCoords'
import type { RiverData } from './types'

export const regionLayers = Object.keys(catalog.region.layers) as RegionLayer[]
export type RegionLayer = keyof typeof catalog.region.layers
export const sizes = catalog.region.long_edges

export type RegionSource = {
  world: string | null; planet: string | null; branch: string | null
  source: 'api' | 'browser' | 'static'
  elevation_source: string
  pack?: string
  climate_result?: string
  water_mode?: WaterMode
}

export const defaultShading = { hillshade_exaggeration: 1, contours: false }
export type Shading = typeof defaultShading

export type RegionJob = {
  shading: Shading
  runtime: string
  frame: PackWindow
  origin: RegionSource
  palette: FieldPalette
  size: number
  ids: RegionLayer[]
  labels: Record<RegionLayer, string>
  elevation: ElevationRaster | MessagePort | Blob
  nativeSize?: [number, number]
  markers: SettlementRecord[]
  rivers?: RiverData | null
  masks?: { sea: string; lake: string } | { pixels: Uint8Array; width: number; height: number }
}

export type RegionReply = { status: 'preparing' } | { status: 'drawing' } | { status: 'progress'; index: number } | { status: 'done'; file: Blob } | { status: 'error' }

export function regionDimensions(frame: PackWindow, size: number) {
  const { extentKmX: x, extentKmY: y } = frame
  const longest = Math.max(x, y)
  return { width: Math.max(1, Math.round(x * size / longest)), height: Math.max(1, Math.round(y * size / longest)) }
}

export function regionRegistration(frame: PackWindow, size: number) {
  const { width, height } = regionDimensions(frame, size)
  const dx = frame.extentKmX / width, dy = -frame.extentKmY / height
  return {
    projection: frame.projection ?? 'local_equirectangular',
    registration: catalog.registration, width, height,
    center_lat: frame.centerLat, center_lon: frame.centerLon, radius_m: frame.radiusKm * 1000,
    extent_km: { x: frame.extentKmX, y: frame.extentKmY },
    pixel_center_km: { x0: (dx - frame.extentKmX) / 2, y0: (frame.extentKmY + dy) / 2, dx, dy },
  }
}

export function regionPoint(point: { lon: number; lat: number }, frame: PackWindow, width: number, height: number) {
  const { x, y } = lonLatToKm(point, frame)
  return { x: (0.5 + x / frame.extentKmX) * width, y: (0.5 - y / frame.extentKmY) * height }
}

export function regionRequest(frame: PackWindow, origin: RegionSource, size: number, ids: RegionLayer[], shading = defaultShading) {
  return {
    schema: catalog.request_schema, scope: 'region', ...origin, ...regionRegistration(frame, size),
    shading, layers: ids.map(id => ({ id, render: catalog.region.layers[id], month: null })),
  }
}

// Match the current selection and source; a settings file never supplies URLs or raster data.
export function loadRegionRequest(raw: unknown, frame: PackWindow, origin: RegionSource, available: RegionLayer[]) {
  const obj = raw as { schema?: string; request?: unknown } | null
  const request = (obj?.schema === catalog.schema ? obj.request : obj) as ReturnType<typeof regionRequest> | null
  if (!request || !Array.isArray(request.layers) || request.layers.length === 0) return null
  const ids = request.layers.map(item => item?.id)
  const size = Math.max(request.width, request.height)
  if (!sizes.includes(size) || new Set(ids).size !== ids.length || ids.some(id => !available.includes(id))) return null
  const shading = 'shading' in request ? request.shading : defaultShading
  const factor = shading?.hillshade_exaggeration
  if (!Number.isInteger(factor) || factor < 1 || factor > 20 || typeof shading.contours !== 'boolean') return null
  const expected = regionRequest(frame, origin, size, ids, { hillshade_exaggeration: factor, contours: shading.contours })
  if (!matches({ ...request, shading }, expected)) return null
  return { ids, size, shading }
}

function matches(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object' ||
      Array.isArray(actual) !== Array.isArray(expected)) return false
  return Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => matches((actual as Record<string, unknown>)[key], value))
}
