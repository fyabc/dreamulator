import RBush from 'rbush'
import { displayRivers, nearestOnReach, reachBox, waterSource } from '../packs/waterDisplay'
import type { WindowEntry } from '../../projects/windowIndex'
import { windowBounds } from '../../projects/windowIndex'
import { regionPackWindow } from '../map/regionWindow'
import { decodeSheet, sheetRegion, type Sheet } from '../packs/regionSheet'
import { lonLatToKm, type PackWindow } from '../packs/packCoords'
import type { CoverageBox } from './exploreRefinement'

export interface FlightSource {
  planet: string
  parent: string
  url: string
  priority?: number
  entry: WindowEntry
}

export function insideFlight(frame: PackWindow, lon: number, lat: number) {
  const { x, y } = lonLatToKm({ lon, lat }, frame)
  return Math.abs(x) <= frame.extentKmX / 2 && Math.abs(y) <= frame.extentKmY / 2
}

type Reach = { minX: number; minY: number; maxX: number; maxY: number; index: number }
export interface LocalWater {
  kind: 'land' | 'sea' | 'lake' | 'river'
  level?: number
  flow?: number
  width?: number
  seasonal?: boolean
  opacity?: number
  bank?: number
}

// Flow and mean-flow widths come from the same directed edges used by Carto.
// The filter footprint changes colour coverage, never the physical exclusion strip.
export function flightField(sheet: Sheet) {
  const { frame, mask, raster, surround, lakeLevels, surroundWater } = sheet
  const widths = (surroundWater ?? sheet).widths
  const rivers = displayRivers(surroundWater ? { ...surroundWater, spacing: sheet.spacing } : sheet)
  const tree = new RBush<Reach>()
  tree.load(rivers.segs.map((line, index) => reachBox(line, index, widths![index] / 2000)))
  const values = surround ?? raster.values
  const scale = surround ? Math.sqrt(surround.length / raster.values.length) : 1
  const width = raster.width * scale,
    height = raster.height * scale
  // Filter through the cut edge when the core and collar share cell centres.
  // Older double-width packets can have a half-cell offset.
  const aligned = (width - raster.width) % 2 === 0 && (height - raster.height) % 2 === 0
  const outerMask = surroundWater?.mask.slice()
  // The sparse lake levels are in scan order. Bake them into the height field
  // so a large lake needs no per-pixel lookup table in the tile worker.
  if (surroundWater) {
    let lake = 0
    for (let i = 0; i < surroundWater.mask.length; i++) {
      if (surroundWater.mask[i] === 2) values[i] = surroundWater.lakeLevels[lake++]
      if (surroundWater.mask[i] === 1) values[i] = Math.min(sheet.sea, values[i])
    }
  }
  const levels = new Map<number, number>()
  let next = 0
  for (let i = 0; i < mask.length; i++) {
    const y = Math.floor(i / raster.width),
      x = i % raster.width
    const col = x + Math.floor((width - raster.width) / 2),
      row = y + Math.floor((height - raster.height) / 2)
    const level = mask[i] === 2 ? lakeLevels![next++] : undefined
    if (aligned) {
      const k = row * width + col
      // The collar carries the terrain-intersected coast even inside the cut.
      const sea = (outerMask ? outerMask[k] : mask[i]) === 1
      if (outerMask) outerMask[k] = level !== undefined ? 2 : Number(sea)
      values[k] = level ?? (sea ? Math.min(sheet.sea, raster.values[i]) : raster.values[i])
    }
    if (level !== undefined && !(aligned && outerMask)) levels.set(i, level)
  }
  const coreSource = aligned && outerMask ? undefined : waterSource(sheet)
  const outerSource = outerMask && waterSource({ mask: outerMask, raster: { width, height } })
  const land: LocalWater = { kind: 'land' },
    ocean: LocalWater = { kind: 'sea', level: sheet.sea }
  function water(lon: number, lat: number, footprint = 0): LocalWater | undefined {
    const p = lonLatToKm({ lon, lat }, frame)
    const { x, y } = p
    const u = x / frame.extentKmX + 0.5,
      v = 0.5 - y / frame.extentKmY
    const core = u >= 0 && u < 1 && v >= 0 && v < 1
    if (outerMask && (aligned || !core)) {
      const a = (u - 0.5) / scale + 0.5, b = (v - 0.5) / scale + 0.5
      if (a < 0 || a >= 1 || b < 0 || b >= 1) return
      const k = outerSource?.(a, b) ?? -1
      if (k >= 0) return outerMask[k] === 2 ? { kind: 'lake', level: values[k] } : ocean
    } else {
      if (!core) return
      const k = coreSource?.(u, v) ?? -1
      if (k >= 0) return mask[k] === 2 ? { kind: 'lake', level: levels.get(k) } : ocean
    }
    if (footprint < 0) return land
    const filter = footprint / 2
    const box = { minX: x - filter, minY: y - filter, maxX: x + filter, maxY: y + filter }
    if (!tree.collides(box)) return land
    let best: LocalWater = land,
      nearest = Infinity,
      opacity = 0
    for (const { index } of tree.search(box)) {
      const dist = Math.sqrt(nearestOnReach(rivers.segs[index], x, y).distance)
      const half = widths![index] / 2000
      const alpha =
        footprint > 0
          ? Math.min(1, (2 * half) / footprint, (half + filter - dist) / footprint)
          : Number(dist <= half && half > 0)
      // Consecutive reaches overlap when the river is wider than the grid.
      // Use the nearest centreline, independent of the spatial index traversal.
      if (alpha <= 0 || alpha < opacity || (alpha === opacity && dist >= nearest)) continue
      nearest = dist
      opacity = alpha
      best = {
        kind: 'river',
        width: widths![index],
        flow: rivers.flows[index],
        seasonal: !!rivers.regimes[index],
        opacity,
        bank: Math.min(1, dist / half) ** 3,
      }
    }
    return best
  }
  return {
    water,
    scale,
    hasOuterWater: !!surroundWater,
    raster: { width, height, values },
    frame: { ...frame, extentKmX: frame.extentKmX * scale, extentKmY: frame.extentKmY * scale },
  }
}

export type FlightField = ReturnType<typeof flightField>

export function flightBoxes(source: FlightSource, radius: number): CoverageBox[] {
  const { entry, planet, parent, url } = source
  const frame = regionPackWindow(sheetRegion(entry), radius)
  const { view } = entry
  // Index the largest supported collar before fetching the packet. Sampling
  // uses its actual extent, including pre-existing double-width packets.
  const bounds = windowBounds({ ...view, span_km: view.span_km * 3, span_km_y: view.span_km_y * 3 }, radius)
  return bounds.map(({ minX, maxX, minY, maxY }) => ({
    id: 'flight/' + entry.digest,
    priority: source.priority,
    lonMin: minX,
    lonMax: maxX,
    latMin: minY,
    latMax: maxY,
    flight: async () => {
      const res = await fetch(url)
      if (!res.ok) throw new Error('Flight data unavailable')
      return flightField(decodeSheet(await res.arrayBuffer(), planet, parent, entry, radius, true))
    },
    frame,
  }))
}

export function flightWeight(frame: PackWindow, scale: number) {
  // Blend only in the outer half-window. A coastal packet retains a full
  // window radius of unblended terrain so the global DEM cannot dam an inlet.
  const fade = scale > 1 ? 2 * scale : 12
  return (lat: number, lon: number) => {
    const { x, y } = lonLatToKm({ lon, lat }, frame)
    const r = Math.max(Math.abs(x) / frame.extentKmX, Math.abs(y) / frame.extentKmY)
    const t = Math.max(0, Math.min(1, (0.5 - r) * fade))
    return t * t * (3 - 2 * t)
  }
}

// Only the rendered footprint fades. Walking and vegetation use physical widths.
export function waterAt(
  windows: { flight?: FlightField; nativeWeight?: CoverageBox['nativeWeight'] }[],
  lon: number, lat: number, footprint = 0,
): LocalWater | undefined {
  let remaining = 1, opacity = 0
  let channel: LocalWater | undefined, base: LocalWater | undefined
  for (const { flight, nativeWeight } of windows) {
    const water = flight?.water(lon, lat, footprint)
    if (!water) continue
    if (footprint <= 0) return water
    const weight = flight?.hasOuterWater && nativeWeight ? nativeWeight(lat, lon) : 1
    if (weight === 1 && remaining === 1) return water
    if (water.kind === 'river') {
      channel ??= water
      opacity += remaining * weight * water.opacity!
    } else if (remaining * weight >= 0.5) base = water
    remaining *= 1 - weight
    if (!remaining) break
  }
  return channel && opacity > 0 ? { ...channel, opacity } : base
}
