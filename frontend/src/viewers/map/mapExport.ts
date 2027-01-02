import type { SettlementRecord } from '../../api/settlements'
import catalog from '../../../../src/dreamulator/map/layer_export.json' with { type: 'json' }
import type { ClimateRasterJob } from './climateDownscale.ts'
import { aboveSea, rasterHeightAboveSea, type ClimateRasterTerrain } from './rasterDomain.ts'
import { traceShore } from './terrainBuffers.ts'
import { makeTerrainColor, DEFAULT_WATER_DEPTH_FACTOR } from './utils/terrainColor.ts'

type Layers = typeof catalog.layers
export type ExportLayer = { [K in keyof Layers]: Layers[K] extends { web: unknown } ? K : never }[keyof Layers]
export const exportLayers = (Object.keys(catalog.layers) as (keyof Layers)[])
  .filter((id): id is ExportLayer => 'web' in catalog.layers[id])
export const exportWidths = catalog.web_widths

export function webLayer(id: ExportLayer, month: number | null) {
  const spec = catalog.layers[id]
  const period = 'monthly' in spec && spec.monthly ? month : null
  return { id, unit: spec.unit, month: period, ...spec.web, ...('palette' in spec ? { palette: spec.palette } : {}) }
}

type ExportTarget = { world: string; planet: string; branch: string | null }

function requestHeader({ world, planet, branch }: ExportTarget, width: number) {
  return {
    schema: catalog.request_schema, world, planet, branch,
    projection: catalog.projection, registration: catalog.registration, width, height: width / 2,
    graticule_deg: 0,
  }
}

export function layerRequest(target: ExportTarget, width: number, ids: ExportLayer[], month: number | null) {
  return {
    ...requestHeader(target, width),
    layers: ids.map(id => {
      const layer = webLayer(id, month)
      return { id, render: layer.render, month: layer.month }
    }),
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// A recipe is scoped to the open map. Never navigate, read external paths,
// drop unavailable layers or substitute the currently selected month.
export function importLayerRequest(input: unknown, target: ExportTarget, month: number | null,
  available: (id: ExportLayer) => boolean) {
  const value = record(input) && input.schema === catalog.schema ? input.request : input
  if (!record(value) || value.schema !== catalog.request_schema ||
      value.projection !== catalog.projection || value.registration !== catalog.registration ||
      value.graticule_deg !== 0 || !Array.isArray(value.layers) || !value.layers.length) {
    return { error: 'invalidRequest' } as const
  }
  if (value.world !== target.world || value.planet !== target.planet || value.branch !== target.branch) {
    return { error: 'wrongMap' } as const
  }
  if (typeof value.width !== 'number' || !exportWidths.includes(value.width) || value.height !== value.width / 2) {
    return { error: 'wrongSize' } as const
  }
  const keys = Object.keys(requestHeader(target, value.width))
  if (Object.keys(value).some(key => key !== 'layers' && !keys.includes(key))) {
    return { error: 'invalidRequest' } as const
  }
  const ids: ExportLayer[] = []
  let changed = false
  for (const item of value.layers) {
    if (!record(item) || typeof item.id !== 'string' ||
        Object.keys(item).some(key => !['id', 'render', 'month'].includes(key))) {
      return { error: 'invalidRequest' } as const
    }
    const id = exportLayers.find(key => key === item.id)
    if (!id || !available(id)) return { error: 'unavailable', layer: item.id } as const
    if (ids.includes(id)) return { error: 'invalidRequest' } as const
    const spec = catalog.layers[id]
    if (item.month !== webLayer(id, month).month) return { error: 'wrongMonth' } as const
    if (item.render !== spec.web.render) {
      if (!('cli' in spec) || item.render !== spec.cli.render) return { error: 'invalidRequest' } as const
      changed = true
    }
    ids.push(id)
  }
  return { ids, width: value.width, changed } as const
}
export type MapPixels = { data: Uint8Array; width: number; height: number }
export type MapRenderJob =
  | { kind: 'terrain' | 'landsea' | 'coast'; terrain: ClimateRasterTerrain }
  | { kind: 'scalar'; climate: ClimateRasterJob }
  | { kind: 'satellite'; image: MapPixels }
  | { kind: 'network'; layer: import('../../api/settlements').NetworkLayer }
  | { kind: 'settlements'; markers: SettlementRecord[] }

export interface ExportRequest {
  job: MapRenderJob
  width: number
  index: number
  count: number
  filename: string
  elevationFile?: Blob
  source: {
    world: string
    planet: string
    branch: string | null
    radius_m: number
    source: 'browser' | 'static' | 'api'
  }
  metadata: ReturnType<typeof webLayer> & { label: string; [key: string]: unknown }
}
export type ExportReply = { status: 'next' } | { status: 'done'; file: Blob } | { status: 'empty' | 'error' }

export function mapRegistration(width: number) {
  return {
    projection: catalog.projection, registration: catalog.registration, width, height: width / 2,
    bounds_deg: catalog.bounds_deg,
    pixel_center_deg: { x0: -180 + 180 / width, y0: 90 - 180 / width, dx: 360 / width, dy: -360 / width },
  }
}

export function mapManifest(data: ExportRequest, layers: ExportRequest['metadata'][], elevationHash: string | null) {
  const request = {
    ...requestHeader(data.source, data.width),
    layers: layers.map(({ id, render, month }) => ({ id, render, month })),
  }
  return { schema: catalog.schema, request, ...data.source, ...mapRegistration(data.width),
    elevation_png_sha256: elevationHash, format: 'PNG RGBA8 sRGB', no_data: 'transparent', layers }
}

export function markerPositions(lon: number, lat: number, width: number, radius: number) {
  const x = (((lon + 180) % 360 + 360) % 360) * width / 360
  const y = (90 - lat) * width / 360
  const xs = [x]
  if (x < radius) xs.push(x + width)
  if (x > width - radius) xs.push(x - width)
  return xs.map(px => ({ x: px, y }))
}

// Native terrain is north-first. Layer textures are south-first for WebGL.
export function northFirst(image: MapPixels) {
  const { data, width, height } = image
  const stride = width * 4
  const output = new Uint8ClampedArray(stride * height)
  for (let row = 0; row < height; row++) {
    output.set(data.subarray(row * stride, (row + 1) * stride), (height - 1 - row) * stride)
  }
  return output
}

export function terrainPixels(layer: 'terrain' | 'landsea' | 'coast', terrain: ClimateRasterTerrain, width: number) {
  const height = width / 2
  const pixels = new Uint8Array(width * height * 4)
  const land = layer === 'coast' ? new Uint8Array(width * height) : null
  const sample = rasterHeightAboveSea(terrain, width, height)
  const color = makeTerrainColor(terrain.minM, terrain.maxM, terrain.seaLevelM, DEFAULT_WATER_DEPTH_FACTOR)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const h = sample(x, y)
      const dry = aboveSea(h)
      if (land) {
        land[i] = Number(dry)
        continue
      }
      if (layer === 'landsea' && !dry) continue
      if (layer === 'landsea') pixels.fill(255, 4 * i, 4 * i + 4)
      else {
        pixels.set(color(h + terrain.seaLevelM, !dry), 4 * i)
        pixels[4 * i + 3] = 255
      }
    }
  }
  if (land) traceShore(land, width, height, pixels, 3)
  return new Uint8ClampedArray(pixels.buffer)
}
