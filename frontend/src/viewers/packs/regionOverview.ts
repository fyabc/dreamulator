import { cubeUV } from '../map/cubeProjection'
import { decode } from '@msgpack/msgpack'
import { kmToLonLat, lonLatToKm, type PackWindow } from './packCoords'

type Packet = {
  version: number
  parent: string
  radius: number
  size: number
  frames: number[][][]
  lakes: Uint8Array
  positions: Uint8Array
  edges: Uint8Array
  lake_links?: Uint8Array
  lake_widths?: Uint8Array
  flow: Uint8Array
  regime: Uint8Array
}

export async function readOverview(bytes: ArrayBuffer, parent: string, radius: number) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  const p = decode(await new Response(stream).arrayBuffer()) as Packet
  const { size, frames, lakes, regime } = p
  const stride = Math.ceil(size * size / 8)
  if (p.version !== 1 || p.parent !== parent || p.radius !== radius ||
    !Number.isSafeInteger(size) || size <= 0 || !(lakes instanceof Uint8Array) || lakes.length !== stride * 6 ||
    frames.length !== 6 || !frames.every(f => f.length === 3 && f.every(a =>
      a.length === 3 && a.every(Number.isFinite))) ||
    ![p.edges, p.positions, p.flow, regime].every(a => a instanceof Uint8Array) ||
    (p.lake_links !== undefined && (!(p.lake_links instanceof Uint8Array) || p.lake_links.length % 8)) ||
    (p.lake_links !== undefined && (!(p.lake_widths instanceof Uint8Array) || p.lake_widths.length * 2 !== p.lake_links.length)) ||
    p.positions.length % 8 || p.edges.length !== regime.length * 8 || p.flow.length !== regime.length * 4)
    throw new Error('Invalid regional overview')
  const positions = new Float32Array(p.positions.slice().buffer)
  const edges = new Uint32Array(p.edges.slice().buffer)
  const lakeWidths = p.lake_links && p.lake_widths ? new Float32Array(p.lake_widths.slice().buffer) : undefined
  const lakeLinks = p.lake_links ? new Uint32Array(p.lake_links.slice().buffer) : undefined
  const flow = new Float32Array(p.flow.slice().buffer)
  if (lakeWidths?.some(v => !Number.isFinite(v) || v <= 0) || lakeLinks?.some(n => n >= positions.length / 2) || !edges.every(n => n < positions.length / 2) ||
      !positions.every((v, i) => Math.abs(v) <= (i % 2 ? 180 : 90)) ||
      !flow.every(v => Number.isFinite(v) && v >= 0) || !regime.every(v => v <= 1))
    throw new Error('Invalid overview geometry')

  // The server supplies the oriented axes for the six equiangular cube faces.
  // The bit plane keeps native lake cells even across the antimeridian and poles.
  function lakeAt(lat: number, lon: number) {
    const { face, u, v } = cubeUV(frames, lon, lat)
    const pixel = (t: number) => Math.max(0, Math.min(size-1, Math.floor(t*size)))
    const cell = pixel(v)*size + pixel(u)
    return !!(lakes[face * stride + (cell >> 3)] & (1 << (cell & 7)))
  }
  return { positions, edges, flow, regime, lakeLinks, lakeWidths, lakeAt, size, frames, lakes }
}

export type Overview = Awaited<ReturnType<typeof readOverview>>

// Project once per map frame. A tile examines only the bins under it, without
// creating a Leaflet object or a nested JS array for every river on the planet.
export function projectOverview(data: Overview, frame: PackWindow) {
  const { positions, edges, flow, regime } = data
  const xy = new Float32Array(positions.length)
  for (let i = 0; i < positions.length; i += 2) {
    const p = lonLatToKm({ lat: positions[i], lon: positions[i + 1] }, frame)
    xy[i] = p.x
    xy[i + 1] = p.y
  }
  const bin = frame.radiusKm / 32
  const buckets = new Map<number, number[]>()
  const key = (x: number, y: number) => x + 512 * y
  let max = 1
  for (let i = 0; i < flow.length; i++) {
    const a = 2 * edges[2 * i], b = 2 * edges[2 * i + 1]
    const x = xy[a], y = xy[a + 1], u = xy[b], v = xy[b + 1]
    // A segment crossing the antipodal projection seam must not span the map.
    if (Math.hypot(x - u, y - v) > Math.PI * frame.radiusKm / 2) continue
    max = Math.max(max, flow[i])
    for (let col = Math.floor(Math.min(x, u) / bin); col <= Math.floor(Math.max(x, u) / bin); col++) {
      for (let row = Math.floor(Math.min(y, v) / bin); row <= Math.floor(Math.max(y, v) / bin); row++) {
        const k = key(col, row)
        const ids = buckets.get(k)
        if (ids) ids.push(i)
        else buckets.set(k, [i])
      }
    }
  }
  return { xy, edges, flow, regime, max, bin, buckets, key }
}

export type ProjectedOverview = ReturnType<typeof projectOverview>

export function paintOverview(ctx: CanvasRenderingContext2D, chart: ProjectedOverview,
  west: number, north: number, step: number, local?: { frame: PackWindow; capKm: number }, frame?: PackWindow) {
  const { xy, edges, flow, max, regime, bin, key, buckets } = chart
  const pad = 3 * step, east = west + step * ctx.canvas.width, south = north - step * ctx.canvas.height
  const visible = new Set<number>()
  for (let x = Math.floor((west - pad) / bin); x <= Math.floor((east + pad) / bin); x++) {
    for (let y = Math.floor((south - pad) / bin); y <= Math.floor((north + pad) / bin); y++) {
      for (const i of buckets.get(key(x, y)) ?? []) visible.add(i)
    }
  }
  const paths = new Map<number, Path2D>()
  const inside = (x: number, y: number) => {
    if (!local || !frame) return false
    if (frame.centerLat !== local.frame.centerLat || frame.centerLon !== local.frame.centerLon) {
      const p = lonLatToKm(kmToLonLat(x, y, frame), local.frame)
      x = p.x
      y = p.y
    }
    return x * x + y * y <= local.capKm ** 2
  }
  for (const i of visible) {
    const a = 2 * edges[i * 2], b = 2 * edges[i * 2 + 1]
    const x = xy[a], y = xy[a + 1], u = xy[b], v = xy[b + 1]
    if (Math.max(x, u) < west - pad || Math.min(x, u) > east + pad ||
      Math.max(y, v) < south - pad || Math.min(y, v) > north + pad) continue
    // The regional graph already contains every edge wholly inside the cap.
    if (local && inside(x, y) && inside(u, v)) continue
    const style = 2 * Math.round(3 * Math.sqrt(flow[i] / max)) + regime[i]
    let path = paths.get(style)
    if (!path) { path = new Path2D(); paths.set(style, path) }
    path.moveTo((x - west) / step, (north - y) / step)
    path.lineTo((u - west) / step, (north - v) / step)
  }
  ctx.lineCap = 'round'
  ctx.strokeStyle = '#1689c5'
  ctx.globalAlpha = .92
  for (const [style, path] of paths) {
    ctx.lineWidth = Math.max(1, Math.min(2.1, 2 / step)) + .5 * (style >> 1)
    ctx.setLineDash(style % 2 ? [8, 1.6, 1.2, 1.6, 1.2, 1.6] : [])
    ctx.stroke(path)
  }
}
