import RBush, { type BBox } from 'rbush'
import type { TerrainWaterRecord } from '../api/terrainWater'

export type WindowEntry = TerrainWaterRecord & {
  digest: string
  tiles: string[]
  bytes: number
}
type Item = BBox & { entry: WindowEntry }

function split(west: number, south: number, east: number, north: number): BBox[] {
  const common = { minY: south, maxY: north }
  if (east - west >= 360) return [{ ...common, minX: -180, maxX: 180 }]
  const left = ((west + 180) % 360 + 360) % 360 - 180
  const right = left + (east - west)
  return right < 180 ? [{ ...common, minX: left, maxX: right }] : [
    { ...common, minX: left, maxX: 180 }, { ...common, minX: -180, maxX: right - 360 },
  ]
}

// An AEQD rectangle is contained by the spherical cap through its corners.
// These boxes select candidates only. Never extend a snapshot into the cap.
export function windowBounds({ lat, lon, span_km: w, span_km_y: h }: WindowEntry['view'], radius: number) {
  if (![lat, lon, w, h, radius].every(Number.isFinite) || Math.abs(lat) > 90 ||
    Math.abs(lon) > 180 || w <= 0 || h <= 0 || radius <= 0) throw new Error('invalid')
  const degree = Math.PI / 180
  const delta = Math.hypot(w, h) / (2 * radius)
  const south = Math.max(-90, lat - delta / degree)
  const north = Math.min(90, lat + delta / degree)
  const dx = south === -90 || north === 90 ? 180 :
    Math.asin(Math.min(1, Math.sin(delta) / Math.cos(lat * degree))) / degree
  return split(lon - dx, south, lon + dx, north)
}

/** One instance per effective planet, branch and root. Keeps native tile addresses intact. */
export class WindowIndex {
  private readonly tree = new RBush<Item>()
  private readonly tiles = new Map<string, WindowEntry[]>()
  constructor(readonly entries: WindowEntry[], radius: number) {
    this.tree.load(entries.flatMap(entry => {
      for (const key of entry.tiles) {
        const group = this.tiles.get(key) ?? []
        group.push(entry)
        this.tiles.set(key, group)
      }
      return windowBounds(entry.view, radius).map(box => ({ ...box, entry }))
    }))
  }
  forTile(address: string): readonly WindowEntry[] {
    return this.tiles.get(address) ?? []
  }
  // Supply east >= west, including across the antimeridian.
  visible(west: number, south: number, east: number, north: number) {
    return [...new Set(split(west, south, east, north).flatMap(box =>
      this.tree.search(box).map(item => item.entry)))]
  }
}
