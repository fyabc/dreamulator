import { decode } from '@msgpack/msgpack'
import type { WindowEntry } from '../../projects/windowIndex'
import type { LonLat } from '../map/utils/mapCoords'
import { regionPackWindow } from '../map/regionWindow'
import { displayRivers, shoreline } from './waterDisplay'
import { decodeRiverLines, projectRiverLines, sheetRegion, type RiverPacket } from './regionSheet'
import { kmToLonLat, lonLatToKm, type PackWindow } from './packCoords'
import type { ElevationRaster } from './elevationRaster'
import type { Overview, ProjectedOverview } from './regionOverview'
import type { JointTier } from './types'

interface Layer {
  width: number
  height: number
  left: number
  top: number
  tier: JointTier
  step: number
  low: number
  quantum: number
  lakeAt?: (u: number, v: number) => boolean
  seaAt?: (u: number, v: number) => boolean
  alpha: Uint8Array
  values: Uint16Array
}
type Packed = Omit<Layer, 'values' | 'seaAt' | 'lakeAt'> & { values: Uint8Array; marine: Uint8Array; lakes?: Uint8Array }
interface GroundPacket {
  lod?: JointTier
  version: number
  digest: string
  parent: string
  pair: string
  radius: number
  levels: Packed[]
  root_lakes?: { size: number; step: number; bits: Uint8Array }
  rivers?: RiverPacket & { tier: JointTier; depths?: Uint8Array; spacing_m?: number[] }
}
export type RegionGround = {
  frame: PackWindow
  levels: Layer[]
  overview?: Overview
  projected?: ProjectedOverview
  capKm?: number
  rootLakeAt?: (x: number, y: number) => boolean
  rivers?: ReturnType<typeof decodeRiverLines> & { edgeSpacing?: Float32Array }
}
export const bands: JointTier[] = ['720m', '90m', '30m']

function lakeSurface(bits: Uint8Array, width: number, height: number, marine?: Uint8Array) {
  if (!(bits instanceof Uint8Array) || (bits.length && bits.length !== Math.ceil(width * height / 8))) {
    throw new Error('Invalid lake mask')
  }
  if (!bits.length) return
  const mask = new Uint8Array(width * height)
  for (let i = 0; i < mask.length; i++) {
    mask[i] = (bits[i >> 3] >> (i & 7)) & 1
    if (mask[i] && marine?.[i]) throw new Error('Overlapping water masks')
  }
  return shoreline({ mask, raster: { width, height } })
}

function rootSurface(root: GroundPacket['root_lakes']) {
  if (root === undefined) return
  const { size, step, bits } = root
  if (!Number.isInteger(size) || size < 1 || size > 1024 || !Number.isFinite(step) || step <= 0) {
    throw new Error('Invalid lake grid')
  }
  const lake = lakeSurface(bits, size, size)
  const span = size * step
  if (lake) return (x: number, y: number) =>
    x * x + y * y <= span * span / 4 && lake(.5 + x / span, .5 - y / span)
}

export function decodeGround(bytes: ArrayBuffer, parent: string, entry: WindowEntry, radius: number, band?: JointTier): RegionGround {
  const p = decode(bytes) as GroundPacket
  const depth = bands.findIndex(tier => tier === (band ?? entry.tier)) + 1
  const first = band ? depth - 1 : 0
  if (p.lod !== band || !depth || depth > bands.findIndex(tier => tier === entry.tier) + 1 ||
    p.version !== 1 || p.digest !== entry.digest || p.parent !== parent || !entry.pair ||
    p.pair !== entry.pair || p.radius !== radius || !Array.isArray(p.levels) ||
    p.levels.length !== depth - first) {
    throw new Error('Invalid terrain context')
  }
  const levels = p.levels.map((layer, i) => {
    const { width, height, step, left, top, alpha, values, low, quantum } = layer
    if (layer.tier !== bands[i + first] || ![width, height, left, top].every(Number.isInteger) ||
      width < 1 || height < 1 || left < -512 || top < -512 || left + width > 512 || top + height > 512 ||
      ![step, low, quantum].every(Number.isFinite) || quantum < 0 || step <= 0 ||
      (i > 0 && step > p.levels[i - 1].step) || !(alpha instanceof Uint8Array) ||
      !(layer.marine instanceof Uint8Array) || layer.marine.length !== Math.ceil(width * height / 8) ||
      !(values instanceof Uint8Array) || alpha.length !== width * height || values.length !== 2 * alpha.length) {
      throw new Error('Invalid terrain level')
    }
    const mask = new Uint8Array(alpha.length)
    for (let j = 0; j < mask.length; j++) mask[j] = (layer.marine[j >> 3] >> (j & 7)) & 1
    const seaAt = shoreline({ mask, raster: { width, height } })
    const lakeAt = layer.lakes === undefined ? undefined : lakeSurface(layer.lakes, width, height, mask)
    return { tier: layer.tier, width, height, step, left, top, low, quantum, alpha, seaAt, lakeAt,
      values: new Uint16Array(values.slice().buffer) }
  })
  const frame = regionPackWindow(sheetRegion(entry), radius)
  const ground = { frame, levels, rootLakeAt: rootSurface(p.root_lakes),
    capKm: p.root_lakes && p.root_lakes.step * p.root_lakes.size / 2 }
  if (p.rivers === undefined) return ground
  if (p.rivers?.tier !== (band ?? entry.tier) || !p.rivers.width_m) throw new Error('Invalid context river tier')
  const rivers = decodeRiverLines(p.rivers)
  const { depths, spacing_m: pitch } = p.rivers
  if (depths === undefined && pitch === undefined) return { ...ground, rivers }
  if (!(depths instanceof Uint8Array) || depths.length !== 2 * rivers.segs.length ||
    !Array.isArray(pitch) || pitch.length !== depth + 1 ||
    !pitch.every((v, i) => Number.isFinite(v) && v > 0 &&
      (i === 0 || (v <= pitch[i - 1] && (i <= first || Math.abs(levels[i - first - 1].step * 1000 - v) < 1e-6))))) {
    throw new Error('Invalid river levels')
  }
  const edgeSpacing = new Float32Array(rivers.segs.length)
  for (let i = 0; i < edgeSpacing.length; i++) {
    const a = depths[i * 2], b = depths[i * 2 + 1]
    if (Math.abs(a - b) > 1 || Math.min(a, b) < 1 || Math.max(a, b) > pitch.length)
      throw new Error('Invalid river transition')
    edgeSpacing[i] = pitch[Math.min(a, b) - 1]
  }
  return { ...ground, rivers: { ...rivers, edgeSpacing } }
}

// Draw one uncut network so that smoothing can use both sides of each boundary.
// Inspection and export always use the independently clipped sheet.
export function contextRivers(ground: RegionGround, frame: PackWindow, spacing: number) {
  if (!ground.rivers) return
  const { segs, flows, regimes, widths, edgeSpacing } = ground.rivers
  return displayRivers({
    rivers: { segs: projectRiverLines(segs, ground.frame, frame), flows, regimes,
      flowMax: flows.reduce((a, b) => Math.max(a, b), 0) },
    spacing, edgeSpacing, widths: widths && Array.from(widths),
  })
}

// Interpolate only complete stencils. Missing samples fall through to the parent.
// Callers reuse one scratch record per tile instead of allocating per pixel.
interface Sample {
  value: number
  weight: number
  lake?: boolean
  marine?: boolean
  tier?: JointTier
}
function sample(ground: RegionGround, x: number, y: number, base: number, result: Sample) {
  result.value = base
  result.weight = 0
  result.tier = undefined
  result.marine = undefined
  result.lake = ground.rootLakeAt?.(x, y) ?? false
  if (ground.overview && (!ground.capKm || x * x + y * y > ground.capKm ** 2)) {
    const point = kmToLonLat(x, y, ground.frame)
    result.lake = ground.overview.lakeAt(point.lat, point.lon)
  }
  for (const l of ground.levels) {
    const u = x / l.step - l.left - .5, v = -y / l.step - l.top - .5
    const a = Math.floor(u), b = Math.floor(v)
    if (a < 0 || b < 0 || a + 1 >= l.width || b + 1 >= l.height) continue
    const i = b * l.width + a, j = i + l.width
    const mask = l.alpha
    if (!mask[i] || !mask[i + 1] || !mask[j] || !mask[j + 1]) continue
    const dx = u - a, dy = v - b
    const blend = (z: Uint8Array | Uint16Array) =>
      (z[i] * (1 - dx) + z[i+1] * dx) * (1 - dy) + (z[j] * (1 - dx) + z[j+1] * dx) * dy
    const alpha = blend(mask) / 255
    const z = l.low + l.quantum * blend(l.values)
    result.value += (z - result.value) * alpha
    result.weight += (1 - result.weight) * alpha
    // Wet/dry membership is categorical. A valid finer bed supersedes the
    // parent even where the elevation still feathers into the coarser level.
    const s = (u + .5) / l.width, t = (v + .5) / l.height
    result.lake = l.lakeAt?.(s, t) ?? false
    if (alpha >= .5 || !result.tier) result.marine = l.seaAt?.(s, t) ?? false
    result.tier = l.tier
  }
}

export function contextSample(ground: RegionGround | undefined, point: LonLat) {
  if (!ground) return
  const { x, y } = lonLatToKm(point, ground.frame)
  const hit: Sample = { value: 0, weight: 0 }
  sample(ground, x, y, 0, hit)
  return hit.tier ? hit : undefined
}

export function mergeGround(
  ground: RegionGround, frame: PackWindow, target: ElevationRaster,
  west: number, north: number, step: number,
) {
  const aligned = ground.frame.centerLat === frame.centerLat && ground.frame.centerLon === frame.centerLon
  const hit: Sample = { value: 0, weight: 0 }
  const { width, height, values } = target
  const weights = new Float32Array(values.length)
  const coast = new Float32Array(values.length)
  const lakes = new Uint8Array(values.length)
  const halfX = frame.extentKmX / 2, halfY = frame.extentKmY / 2
  const span = Math.max(frame.extentKmX, frame.extentKmY)
  for (let row = 0; row < height; row++) {
    const y = north - (row + .5) * step
    for (let col = 0; col < width; col++) {
      const i = row * width + col
      const x = west + (col + .5) * step
      if (aligned) sample(ground, x, y, values[i], hit)
      else {
        const p = lonLatToKm(kmToLonLat(x, y, frame), ground.frame)
        sample(ground, p.x, p.y, values[i], hit)
      }
      if (hit.lake) lakes[i] = 1
      if (!hit.tier) continue
      values[i] = hit.value
      // Distance is in projected kilometres. A tile's zoom only sets the sample spacing.
      const dist = Math.hypot(Math.max(0, Math.abs(x) - halfX), Math.max(0, Math.abs(y) - halfY))
      // A gradual tail avoids drawing a ring at a fixed outer radius.
      const t = dist / (dist + span)
      weights[i] = hit.weight * (1 - t * t * (3 - 2 * t))
      coast[i] = hit.marine ? hit.weight : -hit.weight
    }
  }
  return { weights, coast, lakes }
}
