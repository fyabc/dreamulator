import type { SitingWater } from '../../api/settlements'
import { sitingDryLand } from '../map/sitingMask'
import type { LonLat } from '../map/utils/mapCoords'
import { elevationAt, interpolate, type GlobalElevation } from './elevationRaster'
import { kmToLonLat, type PackWindow } from './packCoords'

type Dry = (lon: number, lat: number) => boolean
const rad = Math.PI / 180

/** Scan rows from the equator out. On each row only the first dry point in
 * order of absolute longitude can improve the spherical distance to (0, 0). */
function nearestLand(source: GlobalElevation, sea: number, centred: boolean, dry?: Dry) {
  const { width, height } = source
  const dy = 180 / Math.max(1, centred ? height : height - 1)
  const dx = 360 / width
  const x0 = width / 2 - (centred ? .5 : 0)
  const direction = x0 % 1 ? 1 : -1
  let best = -Infinity
  let near: LonLat | undefined
  for (let i = 0; i < height; i++) {
    const y = i % 2 ? Math.floor((height + i) / 2) : Math.floor((height - 1 - i) / 2)
    const lat = 90 - (y + (centred ? .5 : 0)) * dy
    const cosLat = Math.cos(lat * rad)
    if (cosLat <= best) break
    for (let j = 0; j < width; j++) {
      const x = Math.floor(x0) + direction * (j % 2 ? (j + 1) / 2 : -j / 2)
      if (x >= width || !(elevationAt(source, y * width + x) > sea)) continue
      const lon = (x - x0) * dx
      const cosine = cosLat * Math.cos(lon * rad)
      if (cosine <= best) break
      if (dry && !dry(lon, lat)) continue
      best = cosine
      near = { lat, lon }
      break
    }
  }
  return near
}

/** Stay within a quarter of the span of the nearest shoreline. Prefer a dry
 * centre with some margin, then land across the frame. Keep small islands. */
function inland(near: LonLat, frame: PackWindow, dry: Dry) {
  const local = { ...frame, centerLat: near.lat, centerLon: near.lon }
  const step = frame.extentKmX / 12
  const at = (x: number, y: number) => kmToLonLat(x * step, y * step, local)
  const land = (p: LonLat) => dry(p.lon, p.lat)
  let winner = near, score = -Infinity
  for (let x = -3; x <= 3; x++) {
    for (let y = -3; y <= 3; y++) {
      const distance = Math.hypot(x, y)
      if (distance > 3 || !land(at(x, y))) continue
      // Avoid jumping across a strait to a different island.
      if (![.25, .5, .75].every(f => land(at(x * f, y * f)))) continue
      let margin = 0, coverage = 0
      for (const dx of [-1, 0, 1]) {
        for (const dy of [-1, 0, 1]) {
          if (land(at(x + dx, y + dy))) margin++
        }
      }
      for (const dx of [-5, -2.5, 0, 2.5, 5]) {
        for (const dy of [-5, -2.5, 0, 2.5, 5]) {
          if (land(at(x + dx, y + dy))) coverage++
        }
      }
      // A fully dry neighbourhood takes precedence over distant land.
      const rank = margin * 26 + coverage - distance / 4
      if (rank > score) { winner = at(x, y); score = rank }
    }
  }
  return winner
}

export function regionLanding(source: GlobalElevation, frame: PackWindow, pixelCentres: boolean,
  sea: number, water?: SitingWater): LonLat | null {
  const dry = sitingDryLand(water)
  const land = (lon: number, lat: number) => {
    const x = (lon + 180) / 360 * source.width - (pixelCentres ? .5 : 0)
    const y = (90 - lat) / 180 * (pixelCentres ? source.height : source.height - 1) - (pixelCentres ? .5 : 0)
    return interpolate(source, x, y, true) > sea && (!dry || dry(lon, lat))
  }
  if (land(0, 0)) return { lon: 0, lat: 0 }
  const near = nearestLand(source, sea, pixelCentres, dry)
  if (!near) return null
  const point = inland(near, frame, land)
  const rounded = { lon: +point.lon.toFixed(6), lat: +point.lat.toFixed(6) }
  return land(rounded.lon, rounded.lat) ? rounded : point
}
