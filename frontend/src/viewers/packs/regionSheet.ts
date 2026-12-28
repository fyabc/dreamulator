import { decode } from '@msgpack/msgpack'
import type { TerrainWaterRecord } from '../../api/terrainWater'
import type { WindowEntry } from '../../projects/windowIndex'
import { regionPackWindow, type RegionWindow } from '../map/regionWindow'
import { interpolate, type ElevationRaster } from './elevationRaster'
import { lonLatToKm, kmToLonLat, sameWindow, type PackWindow } from './packCoords'
import { clipSegment } from './regionGraticule'
import type { RiverData } from './types'

export function sheetRegion({ view }: TerrainWaterRecord): RegionWindow {
  return { lat: view.lat, lon: view.lon, spanKm: view.span_km, spanKmY: view.span_km_y }
}

export interface Sheet {
  frame: PackWindow
  raster: ElevationRaster
  rivers: RiverData
  spacing: number
  sea: number
  mask: Uint8Array
  widths?: number[]
  lakeLevels?: Float32Array
  surround?: Float32Array
}

interface Packet {
  version: number
  parent: string
  digest: string
  planet: string
  tier: string
  display: boolean
  view: TerrainWaterRecord['view']
  pair?: string
  width: number
  height: number
  sea: number
  spacing: number
  elevation: Uint8Array
  mask: Uint8Array
  segments: Uint8Array
  flow: Uint8Array
  regime: Uint8Array
  width_m?: Uint8Array
  lake_levels?: Uint8Array
  surround?: Uint8Array
  radius?: number
}

export function decodeSheet(
  bytes: ArrayBuffer,
  planet: string,
  parent: string,
  entry: WindowEntry,
  radius: number,
  flight = false,
): Sheet {
  const p = decode(bytes) as Packet
  const { width, height, spacing, sea, mask } = p
  const frame = regionPackWindow(sheetRegion(entry), radius)
  if (
    p.version !== 1 ||
    p.parent !== parent ||
    p.digest !== entry.digest ||
    p.planet !== planet ||
    p.tier !== entry.tier ||
    (p.pair ?? undefined) !== entry.pair ||
    p.display !== (entry.water_mode === 'display') ||
    !sameWindow(frame, regionPackWindow(sheetRegion({ ...entry, view: p.view }), radius)) ||
    ![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 1024) ||
    !Number.isFinite(spacing) ||
    spacing <= 0 ||
    !Number.isFinite(sea) ||
    mask.length !== width * height ||
    p.elevation.length !== mask.length * 4 ||
    p.segments.length !== p.regime.length * 16 ||
    p.flow.length !== p.regime.length * 4
  ) {
    throw new Error('Invalid region sheet')
  }
  const values = new Float32Array(p.elevation.slice().buffer)
  const line = new Float32Array(p.segments.slice().buffer)
  const flows = Array.from(new Float32Array(p.flow.slice().buffer))
  if (!line.every(Number.isFinite) || !flows.every(Number.isFinite) || !values.every(Number.isFinite)) {
    throw new Error('Invalid regional samples')
  }
  const widths = p.width_m && new Float32Array(p.width_m.slice().buffer)
  const lakeLevels = p.lake_levels && new Float32Array(p.lake_levels.slice().buffer)
  const surround = p.surround && new Float32Array(p.surround.slice().buffer)
  if (widths && (widths.length !== flows.length || !widths.every((v) => Number.isFinite(v) && v >= 0))) {
    throw new Error('Invalid river widths')
  }
  if (
    flight &&
    (p.radius !== radius ||
      !widths ||
      !lakeLevels ||
      !lakeLevels.every(Number.isFinite) ||
      lakeLevels.length !== mask.reduce((n, m) => n + Number(m === 2), 0) ||
      !mask.every((m) => m <= 2) ||
      (surround && (surround.length !== 4 * values.length || !surround.every(Number.isFinite))))
  ) {
    throw new Error('Invalid flight terrain')
  }
  const segs = flows.map((_, i) => [
    [line[4 * i], line[4 * i + 1]],
    [line[4 * i + 2], line[4 * i + 3]],
  ])
  const kept: number[] = []
  const rivers = clippedRivers(segs, flows, Array.from(p.regime), frame, kept)
  return {
    frame,
    spacing,
    sea,
    mask,
    lakeLevels,
    surround,
    raster: { width, height, values },
    rivers,
    widths: widths && kept.map((i) => widths[i]),
  }
}

// Each line is stored northing first, unlike the x/y clipper. Keep all attributes aligned.
function clippedRivers(
  lines: number[][][],
  flows: number[],
  regimes: number[],
  frame: PackWindow,
  kept?: number[],
): RiverData {
  const result: RiverData = { segs: [], flows: [], regimes: [], flowMax: 0 }
  lines.forEach(([[y, x], [v, u]], i) => {
    const part = clipSegment([x, y], [u, v], frame.extentKmX / 2, frame.extentKmY / 2)
    if (!part) return
    kept?.push(i)
    result.segs.push(part.map(([east, north]) => [north, east]))
    result.flows.push(flows[i])
    result.regimes.push(regimes[i])
    result.flowMax = Math.max(result.flowMax, flows[i])
  })
  return result
}

// Crop only a fully covered rectangle. Never stretch the edge into unregistered ground.
export function cropSheet(source: Sheet, frame: PackWindow): Sheet | null {
  if (sameWindow(source.frame, frame)) return source
  const { raster, rivers, frame: old } = source
  const dx = frame.extentKmX,
    dy = frame.extentKmY
  const point = (x: number, y: number) => lonLatToKm(kmToLonLat(x, y, frame), old)
  const covered = (x: number, y: number) =>
    Math.abs(x) <= old.extentKmX / 2 + 1e-8 && Math.abs(y) <= old.extentKmY / 2 + 1e-8
  for (const x of [-dx / 2, dx / 2])
    for (const y of [-dy / 2, dy / 2]) {
      const p = point(x, y)
      if (!covered(p.x, p.y)) return null
    }
  const width = Math.max(1, Math.round((raster.width * dx) / old.extentKmX))
  const height = Math.max(1, Math.round((raster.height * dy) / old.extentKmY))
  if (width * height > 1024 ** 2) return null
  const values = new Float32Array(width * height),
    mask = new Uint8Array(values.length)
  for (let i = 0; i < values.length; i++) {
    const { x, y } = point(
      (((i % width) + 0.5) / width - 0.5) * dx,
      (0.5 - (Math.floor(i / width) + 0.5) / height) * dy,
    )
    if (!covered(x, y)) return null
    const u = (x / old.extentKmX + 0.5) * raster.width,
      v = (0.5 - y / old.extentKmY) * raster.height
    values[i] = interpolate(raster, u - 0.5, v - 0.5, false)
    mask[i] =
      source.mask[
        Math.min(raster.height - 1, Math.floor(v)) * raster.width + Math.min(raster.width - 1, Math.floor(u))
      ]
  }
  const segs = rivers.segs.map((seg) =>
    seg.map(([y, x]) => {
      const p = lonLatToKm(kmToLonLat(x, y, old), frame)
      return [p.y, p.x]
    }),
  )
  const kept: number[] = []
  const clipped = clippedRivers(segs, rivers.flows, rivers.regimes, frame, kept)
  return {
    ...source,
    frame,
    mask,
    raster: { width, height, values },
    rivers: clipped,
    widths: source.widths && kept.map((i) => source.widths![i]),
  }
}
