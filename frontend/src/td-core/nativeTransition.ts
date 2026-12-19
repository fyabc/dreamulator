import type { NativeLevel } from './nativeSurface.ts'

type Bounds = readonly [number, number, number, number]
type Coverage = {
  box_yx: Bounds
  level: NativeLevel
  state: 'adopted' | 'reference' | 'candidate'
}

const RADIANS = Math.PI / 180
const TURN = 2 * Math.PI
const TRANSITION_KM = 2

function uncovered(from: number, to: number, spans: [number, number][]) {
  const pieces: [number, number][] = []
  let cursor = from
  for (const [lo, hi] of spans.sort((a, b) => a[0] - b[0])) {
    if (hi <= cursor || lo >= to) continue
    if (lo > cursor) pieces.push([cursor, lo])
    cursor = Math.max(cursor, hi)
  }
  if (cursor < to) pieces.push([cursor, to])
  return pieces
}

type Edge = { meridian: boolean; line: number; start: number; stop: number }

function exposedEdges(boxes: Bounds[], rows: number, cols: number) {
  const latitude = (y: number) => Math.PI / 2 - y * Math.PI / rows
  const longitude = (x: number) => x * TURN / cols - Math.PI
  const edges: Edge[] = []
  for (const [y, x, endY, endX] of boxes) {
    const west = x === 0 ? cols : x
    const east = endX === cols ? 0 : endX
    for (const [line, covered] of [
      [x, boxes.filter(box => box[3] === west)],
      [endX, boxes.filter(box => box[1] === east)],
    ] as const) {
      for (const [from, to] of uncovered(y, endY, covered.map(([a, , c]) => [a, c]))) {
        edges.push({ meridian: true, line: longitude(line), start: latitude(to), stop: latitude(from) })
      }
    }
    for (const [line, covered] of [
      [y, boxes.filter(box => box[2] === y)],
      [endY, boxes.filter(box => box[0] === endY)],
    ] as const) {
      if (line === 0 || line === rows) continue
      for (const [from, to] of uncovered(x, endX, covered.map(([, b, , d]) => [b, d]))) {
        edges.push({ meridian: false, line: latitude(line), start: longitude(from), stop: longitude(to) })
      }
    }
  }
  return edges
}

/** Weight of the adopted level beside an exposed edge. Adjacent peers share the interior. */
export function nativeTransition(manifest: {
  native_shape_yx: readonly [number, number]
  subdivisions_per_native_pixel: Record<NativeLevel, number>
  radius_km: number
  records: Record<string, Coverage>
}) {
  const [rows, cols] = manifest.native_shape_yx
  const { radius_km: radius, subdivisions_per_native_pixel: scale } = manifest
  const edges = new Map<NativeLevel, Edge[]>()
  const adopted = Object.values(manifest.records).filter(record => record.state === 'adopted')
  for (const level of ['intermediate', '90m', '30m'] as const) {
    const boxes = adopted.filter(record => record.level === level).map(record => record.box_yx)
    edges.set(level, exposedEdges(boxes, rows * scale[level], cols * scale[level]))
  }

  const limit = Math.min(Math.PI, TRANSITION_KM / radius)
  const limitH = Math.sin(limit / 2) ** 2
  return (level: NativeLevel, lat: number, lon: number) => {
    const phi = lat * RADIANS
    const lambda = lon * RADIANS
    const cosPhi = Math.cos(phi)
    let nearest = limitH
    for (const edge of edges.get(level) ?? []) {
      let targetLat: number
      let deltaLon: number
      if (edge.meridian) {
        if (phi < edge.start - limit || phi > edge.stop + limit) continue
        deltaLon = lambda - edge.line
        const projected = Math.atan2(Math.sin(phi), cosPhi * Math.cos(deltaLon))
        targetLat = Math.min(edge.stop, Math.max(edge.start, projected))
      } else {
        if (Math.abs(phi - edge.line) > limit) continue
        targetLat = edge.line
        const offset = ((lambda - edge.start) % TURN + TURN) % TURN
        const arc = edge.stop - edge.start
        deltaLon = offset <= arc ? 0 : Math.min(offset - arc, TURN - offset)
      }
      const h = Math.sin((phi - targetLat) / 2) ** 2 +
        cosPhi * Math.cos(targetLat) * Math.sin(deltaLon / 2) ** 2
      nearest = Math.min(nearest, h)
    }
    if (nearest >= limitH) return 1
    const t = 2 * Math.asin(Math.sqrt(nearest)) / limit
    return t * t * (3 - 2 * t)
  }
}
