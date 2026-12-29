import RBush from 'rbush'
import { displayRivers, nearestOnReach, reachBox, shoreline } from '../packs/waterDisplay'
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
  const { frame, mask, widths, raster, surround, lakeLevels } = sheet
  const rivers = displayRivers(sheet)
  const seaAt = shoreline(sheet)
  const tree = new RBush<Reach>()
  tree.load(rivers.segs.map((line, index) => reachBox(line, index, widths![index] / 2000)))
  const values = surround ?? raster.values
  const scale = surround ? Math.sqrt(surround.length / raster.values.length) : 1
  const width = raster.width * scale,
    height = raster.height * scale
  const levels = new Map<number, number>()
  let next = 0
  for (let i = 0; i < mask.length; i++) {
    const y = Math.floor(i / raster.width),
      x = i % raster.width
    const col = x + Math.floor((width - raster.width) / 2),
      row = y + Math.floor((height - raster.height) / 2)
    if (mask[i] === 2) levels.set(i, lakeLevels![next++])
    if ((width - raster.width) % 2 === 0 && (height - raster.height) % 2 === 0) {
      values[row * width + col] =
        levels.get(i) ?? (mask[i] === 1 ? Math.min(sheet.sea, raster.values[i]) : raster.values[i])
    }
  }
  const land: LocalWater = { kind: 'land' },
    ocean: LocalWater = { kind: 'sea', level: sheet.sea }
  function water(lon: number, lat: number, footprint = 0): LocalWater | undefined {
    const p = lonLatToKm({ lon, lat }, frame)
    const { x, y } = p
    const u = x / frame.extentKmX + 0.5,
      v = 0.5 - y / frame.extentKmY
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return
    const k = Math.floor(v * raster.height) * raster.width + Math.floor(u * raster.width)
    if (mask[k] === 2) return { kind: 'lake', level: levels.get(k) }
    if (seaAt?.(u, v)) return ocean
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
