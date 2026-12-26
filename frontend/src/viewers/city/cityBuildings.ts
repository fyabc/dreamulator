/** Shared building geometry and appearance for the plan and the globe.
 * Local axes are east, north and up. All dimensions are metres. */
import type { CityBuilding, CityPlan, CityPoint } from '../../api/city'
import { colorForUse } from './cityMapRenderer'

type Quad = [CityPoint, CityPoint, CityPoint, CityPoint]

function turn(a: CityPoint, b: CityPoint, c: CityPoint) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

function spanBetween(a: CityPoint, b: CityPoint) {
  return Math.hypot(a[0] - b[0], a[1] - b[1])
}

/** Retain the four actual corners. For larger rings and concavities clip
 * the smallest valid ear at a time, so no new land is occupied. */
function buildingPose(footprint: CityPoint[]) {
  if (!footprint || footprint.length < 3) return null
  const ring = footprint.filter(([x, y], i) => {
    const prev = footprint[(i + footprint.length - 1) % footprint.length]
    return x !== prev[0] || y !== prev[1]
  })
  if (ring.length < 3) return null
  const area = ring.reduce((sum, a, i) => sum + turn(ring[0], a, ring[(i + 1) % ring.length]), 0)
  if (Math.abs(area) < 1e-6) return null
  if (area < 0) ring.reverse()
  while (ring.length > 3) {
    const n = ring.length
    let convex = true, smallest = Infinity, ear = -1
    for (let i = 0; i < n; i++) {
      const a = ring[(i + n - 1) % n], b = ring[i], c = ring[(i + 1) % n]
      const size = turn(a, b, c)
      if (size <= 0) convex = false
      if (size < 0 || size >= smallest) continue
      if (ring.some(p => p !== a && p !== b && p !== c
        && turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0)) continue
      smallest = size
      ear = i
    }
    if (convex && n === 4) break
    if (ear < 0) return null
    ring.splice(ear, 1)
  }

  // Split a triangle's longest wall. Its midpoint and the opposite
  // vertex form the diagonal of the two flat roof triangles.
  const triangle = ring.length === 3
  let start = 0
  if (triangle) {
    const lengths = ring.map((p, i) => spanBetween(p, ring[(i + 1) % 3]))
    start = lengths.indexOf(Math.max(...lengths))
    const a = ring[start], b = ring[(start + 1) % 3]
    start++
    ring.splice(start, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])
  } else {
    // Keep the long pair along local X and order it west to east.
    const [a, b, c, d] = ring
    if (spanBetween(a, b) + spanBetween(c, d) < spanBetween(b, c) + spanBetween(d, a)) start = 1
    const p = ring[start], q = ring[start + 1]
    if (q[0] < p[0] || (q[0] === p[0] && q[1] < p[1])) start += 2
  }
  const corners = ring.slice(start).concat(ring.slice(0, start)) as Quad
  const [a, b, c, d] = corners
  const cx = (a[0] + b[0] + c[0] + d[0]) / 4
  const cy = (a[1] + b[1] + c[1] + d[1]) / 4
  const length = (spanBetween(a, b) + spanBetween(c, d)) / 2
  const width = (spanBetween(b, c) + spanBetween(d, a)) / 2
  return { cx, cy, corners, length, width, triangle }
}

type RGB = [number, number, number]
type Roof = 'flat' | 'gable' | 'shed'
export interface CityBuildingPose {
  cx: number
  cy: number
  corners: Quad
  length: number
  width: number
  height: number
  baseElevation: number
  streetClearance: number
  roof: Roof
  wallColor: RGB
  roofColor: RGB
  // Bays on the long and short sides, storeys, packed style + 4 * entrance face + 16 * variant.
  layout: [number, number, number, number]
}

const masonry = ['#ecdfc6', '#d9c5a9', '#c59375', '#d1c5b7', '#f3e8d7', '#d5ae91']
const offices = ['#d7cfbb', '#cfb698', '#c69a7b', '#b6c1c4', '#e2ddcd']
const civic = ['#f1e7d4', '#debfa7', '#e1d7bb', '#c7b6a4']
const works = ['#a7afb2', '#cfcbc1', '#ba9982', '#c1b49d']
const tile = ['#a65038', '#924635', '#b96643', '#605e5b', '#7e4d3a', '#b77b59']
const metal = ['#70828a', '#858783', '#b4b5ac', '#69747c']
const gravel = ['#a69786', '#9b9387', '#858684', '#c0b8a7', '#74787b']

function color(hex: string): RGB {
  const n = parseInt(hex.slice(1), 16)
  return [n >> 16, (n >> 8) & 255, n & 255]
}

function tint(base: string, accent: RGB, weight: number): RGB {
  const rgb = color(base)
  for (let i = 0; i < 3; i++) rgb[i] = Math.round(rgb[i] + (accent[i] - rgb[i]) * weight)
  return rgb
}

// Stable under viewport culling and reordering, including sequential IDs.
function variant(id: string, seed: number) {
  let v = seed | 0
  for (let i = 0; i < id.length; i++) v = Math.imul(v ^ id.charCodeAt(i), 16777619)
  v = Math.imul(v ^ (v >>> 16), 0x45d9f3b)
  return (v ^ (v >>> 16)) >>> 0
}

interface StreetSegment {
  x: number
  y: number
  dx: number
  dy: number
  lengthSq: number
  halfWidth: number
}

/** Local street index for the visual entrance. Split long regional exits so
 *  a diagonal across the tile never fills a city-sized bounding box. */
function indexStreets(plan: CityPlan) {
  const span = 64
  const grid = new Map<string, StreetSegment[]>()
  const bucket = (x: number, y: number) => Math.floor(x / span) + ',' + Math.floor(y / span)
  const insert = (seg: StreetSegment) => {
    const n = Math.ceil(Math.sqrt(seg.lengthSq) / span)
    for (let i = 0; i <= n; i++) {
      const key = bucket(seg.x + i / n * seg.dx, seg.y + i / n * seg.dy)
      const list = grid.get(key)
      if (!list) grid.set(key, [seg])
      else if (list[list.length - 1] !== seg) list.push(seg)
    }
  }
  for (const road of plan.streets?.lines ?? []) {
    for (let i = 1; i < road.points.length; i++) {
      const [x, y] = road.points[i - 1]
      const dx = road.points[i][0] - x, dy = road.points[i][1] - y
      const lengthSq = dx * dx + dy * dy
      if (lengthSq > 0) insert({ x, y, dx, dy, lengthSq, halfWidth: road.width_m / 2 })
    }
  }
  return ({ cx, cy, corners }: CityBuildingPose) => {
    let best = span * span, east = 0, north = 0, halfWidth = 0
    for (let x = -1; x <= 1; x++) {
      for (let y = -1; y <= 1; y++) {
        for (const seg of grid.get(bucket(cx + x * span, cy + y * span)) ?? []) {
          const u = seg.x - cx, v = seg.y - cy
          const t = Math.min(1, Math.max(0, -(u * seg.dx + v * seg.dy) / seg.lengthSq))
          const dx = u + seg.dx * t, dy = v + seg.dy * t
          const d = dx * dx + dy * dy
          if (d >= best) continue
          halfWidth = seg.halfWidth
          best = d
          east = dx
          north = dy
        }
      }
    }
    let side = 0, facing = -Infinity, extent = 0
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4]
      const normal = ((b[1] - a[1]) * east - (b[0] - a[0]) * north) / spanBetween(a, b)
      if (normal > facing) {
        facing = normal
        side = i
      }
      extent = Math.max(extent, (a[0] - cx) * east + (a[1] - cy) * north)
    }
    const clearance = best > 0 && best < span * span ? (best - extent) / Math.sqrt(best) - halfWidth : 0
    return { side, clearance }
  }
}

function describe(building: CityBuilding, seed: number, fallback: number, thematic: boolean): CityBuildingPose | null {
  const shape = buildingPose(building.footprint)
  if (!shape) return null
  const { triangle, ...pose } = shape
  const height = Math.max(3, Number(building.height_m) || 6)
  const floors = Math.max(1, Math.round(Number(building.stories) || height / 3.2))
  const use = building.use
  const style = use === 'commercial' ? 1 : use === 'public' || use === 'municipal' ? 2
    : use === 'industrial' || use === 'warehouse' || use === 'port' ? 3 : 0
  const bits = variant(building.id, seed)
  const walls = [masonry, offices, civic, works][style]
  const roof: Roof = triangle ? 'flat' : style === 3 ? 'shed'
    : floors <= 3 && (style === 0 ? bits % 5 !== 0 : bits % 5 === 0) ? 'gable' : 'flat'
  const roofs = roof === 'flat' ? gravel : roof === 'shed' ? metal : tile
  const accent = color(colorForUse(use).fill)
  const bay = [3.2, 3.6, 3.8, 5.5][style]
  return {
    ...pose, height, roof, streetClearance: 0,
    baseElevation: building.base_elevation_m ?? fallback,
    wallColor: tint(walls[(bits >>> 8) % walls.length], accent, thematic ? 0.46 : 0.04),
    roofColor: tint(roofs[(bits >>> 16) % roofs.length], accent, thematic ? 0.38 : 0),
    layout: [Math.max(1, Math.round(pose.length / bay)), Math.max(1, Math.round(pose.width / bay)), floors, style + (bits & 255) * 16],
  }
}

export function describeBuildings(plan: CityPlan, view: 'plan' | 'explorer') {
  const result: CityBuildingPose[] = []
  const entrance = indexStreets(plan)
  for (const building of plan.buildings ?? []) {
    const pose = describe(building, plan.recipe?.seed ?? 0, plan.anchor?.elevation_m ?? 0, view === 'plan')
    if (!pose) continue
    const { side, clearance } = entrance(pose)
    pose.layout[3] += 4 * side
    pose.streetClearance = clearance
    result.push(pose)
  }
  return result
}

/** One batch per occupied grid square, with tight bounds for frustum culling. */
export function buildingBatches(poses: CityBuildingPose[], span: number) {
  const groups = new Map<string, number[]>()
  poses.forEach(({ cx, cy }, i) => {
    const key = Math.floor(cx / span) + ',' + Math.floor(cy / span)
    const group = groups.get(key)
    if (group) group.push(i)
    else groups.set(key, [i])
  })
  return groups.values()
}

type Point = [number, number, number]

// Share the exact same indexed shell in both renderers. z=1 is the top of
// the last storey. The ridge above it is decorative, with no extra floor.
function shell(rise: number, roofCode: number) {
  const positions: Point[] = []
  const faces: Point[] = []
  const indices: number[] = []
  // Face codes 0..3: south, east, north, west. Codes 4..6 are roofs. Keep seams between faces so
  // their normals stay sharp and the bay coordinates can wrap separately.
  const quad = (a: Point, b: Point, c: Point, d: Point, face: number, ridge?: Point) => {
    const i = positions.length
    positions.push(a, b, c, d)
    faces.push([0, 0, face], [1, 0, face], [1, 1, face], [0, 1, face])
    indices.push(i, i + 1, i + 2, i, i + 2, i + 3)
    if (ridge) {
      positions.push(ridge)
      faces.push([0.5, ridge[2], face])
      indices.push(i + 3, i + 2, i + 4)
    }
  }
  const sw: Point = [-0.5, -0.5, 1], se: Point = [0.5, -0.5, 1]
  const nw: Point = [-0.5, 0.5, 1], ne: Point = [0.5, 0.5, 1]
  const west: Point = [-0.5, 0, 1 + rise], east: Point = [0.5, 0, 1 + rise]
  quad([-0.5, -0.5, 0], [0.5, -0.5, 0], se, sw, 0)
  quad([0.5, -0.5, 0], [0.5, 0.5, 0], ne, se, 1, rise ? east : undefined)
  quad([0.5, 0.5, 0], [-0.5, 0.5, 0], nw, ne, 2)
  quad([-0.5, 0.5, 0], [-0.5, -0.5, 0], sw, nw, 3, rise ? west : undefined)
  if (rise) {
    quad(sw, se, east, west, roofCode)
    quad(ne, nw, west, east, roofCode)
  } else quad(sw, se, ne, nw, roofCode)
  return { positions, faces, indices }
}

export const BUILDING_SHELLS = { flat: shell(0, 4), gable: shell(0.32, 5), shed: shell(0.16, 6) }
