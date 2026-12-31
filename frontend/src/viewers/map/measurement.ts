import { Vector3 } from 'three'
import { guidance } from '../explore/navigationModel'
import type { LonLat } from './utils/mapCoords'

export type Mode = 'drawing' | 'line' | 'area'
export type Path = { points: LonLat[]; mode: Mode }
export const maxVertices = 256
const rad = Math.PI / 180
const eps = 1e-10

export function decodePath(raw: string | null, scope: string): Path | null {
  if (!raw || raw.length > 16000) return null
  try {
    const [key, mode, ...pairs] = JSON.parse(raw) as [string, Mode, ...[number, number][]]
    if (key !== scope || !['drawing', 'line', 'area'].includes(mode) || pairs.length > maxVertices
      || pairs.length < (mode === 'area' ? 3 : mode === 'line' ? 2 : 0)) return null
    if (!pairs.every(p => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) &&
      Math.abs(p[0]) <= 180 && Number.isFinite(p[1]) && Math.abs(p[1]) <= 90)) return null
    return { mode, points: pairs.map(([lon, lat]) => ({ lon, lat })) }
  } catch { return null }
}

export function encodePath(path: Path, scope: string) {
  return JSON.stringify([scope, path.mode, ...path.points.map(p =>
    [Number(p.lon.toFixed(7)), Number(p.lat.toFixed(7))])])
}

function unit({ lon, lat }: LonLat) {
  const r = Math.cos(lat * rad)
  return new Vector3(r * Math.cos(lon * rad), r * Math.sin(lon * rad), Math.sin(lat * rad))
}

function cross(a: Vector3, b: Vector3) { return new Vector3().crossVectors(a, b) }

export function pathCentre(points: LonLat[]) {
  if (!points.length) return null
  const sum = points.reduce((v, p) => v.add(unit(p)), new Vector3())
  if (sum.length() < eps) return points[0]
  return { lon: Math.atan2(sum.y, sum.x) / rad, lat: Math.atan2(sum.z, Math.hypot(sum.x, sum.y)) / rad }
}

export function arcPoints(start: LonLat, end: LonLat) {
  const a = unit(start), b = unit(end)
  const normal = cross(a, b)
  if (normal.length() < eps) return []
  const angle = Math.atan2(normal.length(), a.dot(b))
  const n = Math.ceil(angle / (rad * 0.5))
  normal.normalize()
  const result = [start]
  for (let i = 1; i < n; i++) {
    const v = a.clone().applyAxisAngle(normal, angle * i / n)
    result.push({ lon: Math.atan2(v.y, v.x) / rad, lat: Math.atan2(v.z, Math.hypot(v.x, v.y)) / rad })
  }
  result.push(end)
  return result
}

type Edge = { a: Vector3; b: Vector3; normal: Vector3 }
function contains(edge: Edge, p: Vector3) {
  return cross(edge.a, p).dot(edge.normal) >= -eps && cross(p, edge.b).dot(edge.normal) >= -eps
}

function intersects(edges: Edge[]) {
  for (const [i, edge] of edges.entries()) {
    const prev = edges[(i + edges.length - 1) % edges.length]
    if (edge.normal.distanceTo(prev.normal.clone().negate()) < eps) return true
    for (let j = i + 2; j < edges.length; j++) {
      if (i === 0 && j === edges.length - 1) continue
      const other = edges[j]
      const axis = cross(edge.normal, other.normal)
      if (axis.length() < eps) {
        if (contains(edge, other.a) || contains(other, edge.a)) return true
        continue
      }
      axis.normalize()
      if (contains(edge, axis) && contains(other, axis)) return true
      axis.negate()
      if (contains(edge, axis) && contains(other, axis)) return true
    }
  }
  return false
}

// Gauss–Bonnet on a unit sphere: the signed changes of tangent at vertices
// give the excess without choosing a potentially antipodal fan origin.
function exteriorTurn(edges: Edge[]) {
  let turn = 0
  edges.forEach(({ a, normal }, i) => {
    const prev = edges[(i + edges.length - 1) % edges.length].normal
    turn += Math.atan2(a.dot(cross(prev, normal)), prev.dot(normal))
  })
  return turn
}

export function measurePath({ points, mode }: Path, radiusKm: number) {
  const closed = mode === 'area'
  const chain = closed ? [...points, points[0]] : points
  const vectors = chain.map(unit)
  const segments = chain.slice(1).map((end, i) => guidance(points[i], end, radiusKm, 0))
  const edges = vectors.slice(1).map((b, i) => ({ a: vectors[i], b, normal: cross(vectors[i], b).normalize() }))
  const length = segments.reduce((km, seg) => km + seg.km, 0)
  const invalid = edges.find(({ a, b }) => cross(a, b).length() < eps)
  let error: 'duplicate' | 'antipodal' | 'crossing' | 'degenerate' | null = null
  let area: number | null = null
  let orientation = 0
  if (invalid) error = invalid.a.dot(invalid.b) < 0 ? 'antipodal' : 'duplicate'
  else if (closed && intersects(edges)) error = 'crossing'
  else if (closed) {
    const turn = exteriorTurn(edges)
    orientation = Math.sign(turn)
    const excess = 2 * Math.PI - Math.abs(turn)
    if (excess <= 1e-14) error = 'degenerate'
    else area = excess * radiusKm ** 2
  }
  return { segments, length, area, error, boundary: area && orientation ? { edges, orientation } : null }
}
