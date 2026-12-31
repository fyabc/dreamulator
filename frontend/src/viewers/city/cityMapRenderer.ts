/** Shared city cartography and offscreen texture rendering for 3D views. */

import type { CityPlan, CityPoint } from '../../api/city'
import { inlaySite } from './cityPaving'

export interface CityBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

export interface CityViewport {
  centerX: number
  centerY: number
  /** Pixels per metre. */
  scale: number
}

export interface CityLayerVisibility {
  surroundings: boolean
  landUse: boolean
  buildings: boolean
  roads: boolean
  water: boolean
  blockOutlines: boolean
}

export const DEFAULT_CITY_LAYERS: CityLayerVisibility = {
  surroundings: true,
  landUse: true,
  buildings: true,
  roads: true,
  water: true,
  blockOutlines: false,
}

interface UseColors {
  fill: string
  edge: string
}

const CITY_COLORS: Record<string, UseColors> = {
  residential: { fill: '#f2c84b', edge: '#8a6a30' },
  public: { fill: '#d9483b', edge: '#8f2f25' },
  commercial: { fill: '#e46a55', edge: '#9e3a2d' },
  industrial: { fill: '#9a6a4a', edge: '#5f3f2c' },
  warehouse: { fill: '#9a75b8', edge: '#5f3f7a' },
  municipal: { fill: '#c08a4e', edge: '#7d552c' },
  green: { fill: '#a6d27e', edge: '#5f8a3c' },
  ecological: { fill: '#84ae66', edge: '#5f8a3c' },
  plaza: { fill: '#f4d58f', edge: '#a58b47' },
  port: { fill: '#c7c1b0', edge: '#6b6558' },
}

const PAPER = '#f8f4e9'
const NATURE_FILL = '#ceddb8'
const FARMLAND_FILLS = ['#e1e0a4', '#d3d293']
export const RIVER_FILL = '#2c5c82'
const RIVER_EDGE = '#1e405c'
const STREET_FILL = '#ffffff'
const STREET_CASING = '#9a9384'
const MAIN_FILL = '#fff7dd'
const MAIN_CASING = '#7b7363'
const BRIDGE_FILL = '#ffffff'
const BRIDGE_EDGE = '#333333'
const BLOCK_EDGE = '#6f6655'

const ROAD_ORDER = ['street', 'collector', 'main'] as const

function mixHex(a: string, b: string, amount: number): string {
  const pa = parseHex(a)
  const pb = parseHex(b)
  const t = Math.max(0, Math.min(1, amount))
  const c = pa.map((value, index) => Math.round(value + (pb[index] - value) * t))
  return `#${c.map(value => value.toString(16).padStart(2, '0')).join('')}`
}

function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace('#', '')
  const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean
  const value = Number.parseInt(full, 16)
  if (!Number.isFinite(value)) return [128, 128, 128]
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

export function colorForUse(use: string | undefined): UseColors {
  return CITY_COLORS[use ?? 'residential'] ?? CITY_COLORS.residential
}

/** A joint plan is expressed relative to its anchor, not the window centre. */
export function cityWindowBounds(plan: CityPlan): CityBounds | undefined {
  const span = plan.tile?.view?.span_km
  const { tile_x_m: east, tile_y_m: north } = plan.anchor ?? {}
  if (!span || span <= 0 || east == null || north == null) return
  const half = span * 500
  return { minX: -half - east, maxX: half - east, minY: -half - north, maxY: half - north }
}

export function cityPlanBounds(plan: CityPlan): CityBounds {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  const add = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  const addRing = (ring: CityPoint[] | undefined): void => {
    if (!ring) return
    for (const point of ring) add(point[0], point[1])
  }
  for (const block of plan.blocks ?? []) addRing(block.polygon)
  for (const facility of plan.port?.facilities ?? []) addRing(facility.polygon)
  for (const village of plan.villages ?? []) add(village.center[0], village.center[1])
  if (!Number.isFinite(minX)) {
    for (const line of plan.streets?.lines ?? []) addRing(line.points)
  }
  if (!Number.isFinite(minX)) {
    const radius = Number(plan.recipe?.city_radius_m) || 1000
    minX = -radius
    maxX = radius
    minY = -radius
    maxY = radius
  }
  const padX = Math.max((maxX - minX) * 0.08, 40)
  const padY = Math.max((maxY - minY) * 0.08, 40)
  return { minX: minX - padX, maxX: maxX + padX, minY: minY - padY, maxY: maxY + padY }
}

export function squareBounds(bounds: CityBounds): CityBounds {
  const cx = (bounds.minX + bounds.maxX) / 2
  const cy = (bounds.minY + bounds.maxY) / 2
  const half = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, 1) / 2
  return { minX: cx - half, maxX: cx + half, minY: cy - half, maxY: cy + half }
}

export function fitCityViewport(
  bounds: CityBounds,
  width: number,
  height: number,
  padding = 22,
): CityViewport {
  const spanX = Math.max(bounds.maxX - bounds.minX, 1e-6)
  const spanY = Math.max(bounds.maxY - bounds.minY, 1e-6)
  const safeWidth = Math.max(width - padding * 2, 1)
  const safeHeight = Math.max(height - padding * 2, 1)
  const scale = Math.min(safeWidth / spanX, safeHeight / spanY)
  return {
    centerX: (bounds.minX + bounds.maxX) / 2,
    centerY: (bounds.minY + bounds.maxY) / 2,
    scale,
  }
}

function traceRing(ctx: CanvasRenderingContext2D, ring: CityPoint[]): void {
  if (!ring.length) return
  ctx.moveTo(ring[0][0], ring[0][1])
  for (let index = 1; index < ring.length; index++) {
    ctx.lineTo(ring[index][0], ring[index][1])
  }
  ctx.closePath()
}

// In Chromium, closePath gets progressively slower as a compound path grows.
// Split independent features only. A polygon and its holes must stay together.
const RINGS_PER_PATH = 32

function smoothRiver(
  points: CityPoint[],
  widths: number[],
  iterations = 3,
): { points: CityPoint[]; widths: number[] } {
  let pts: CityPoint[] = points.map(point => [point[0], point[1]])
  let ws = points.map((_, index) => widths[Math.min(index, widths.length - 1)] ?? 8)
  for (let step = 0; step < iterations; step++) {
    if (pts.length < 3) break
    const nextPts: CityPoint[] = [pts[0]]
    const nextWs: number[] = [ws[0]]
    for (let index = 0; index < pts.length - 1; index++) {
      const [ax, ay] = pts[index]
      const [bx, by] = pts[index + 1]
      const aw = ws[index]
      const bw = ws[index + 1]
      nextPts.push([ax * 0.75 + bx * 0.25, ay * 0.75 + by * 0.25])
      nextPts.push([ax * 0.25 + bx * 0.75, ay * 0.25 + by * 0.75])
      nextWs.push(aw * 0.75 + bw * 0.25)
      nextWs.push(aw * 0.25 + bw * 0.75)
    }
    nextPts.push(pts[pts.length - 1])
    nextWs.push(ws[ws.length - 1])
    pts = nextPts
    ws = nextWs
  }
  return { points: pts, widths: ws }
}

export interface CityPolygon {
  exterior: CityPoint[]
  holes?: CityPoint[][]
}

interface PolygonBatch {
  polygons: CityPolygon[]
  natural?: boolean
  paving?: boolean
  fill?: string
  edge?: string
  edgePx: number
}

export interface CityLine {
  points: CityPoint[]
  avenue?: boolean
  /** Width of each segment, or a single width for the entire line. */
  widthM: number | number[]
}

interface LineBatch {
  lines: CityLine[]
  color: string
  extraPx: number
  minPx: number
}

export type CityBatch = { layer: keyof CityLayerVisibility | 'bridges' } & (PolygonBatch | LineBatch)

export function cityBackground(plan: CityPlan, layers: CityLayerVisibility): string {
  return layers.surroundings && plan.surroundings ? NATURE_FILL : PAPER
}

/** Keep geometry, painter's order and cartographic rules identical for both backends. */
export function cityBatches(plan: CityPlan, layers?: CityLayerVisibility): CityBatch[] {
  const { base, detail } = cityBatchGroups(plan, layers)
  return base.concat(detail)
}

function cityBatchGroups(plan: CityPlan, layers?: CityLayerVisibility, physical = false) {
  const base: CityBatch[] = []
  const detail: CityBatch[] = []
  let batches = base
  const enabled = (key: keyof CityLayerVisibility) => !layers || layers[key]
  const polygons = (
    layer: CityBatch['layer'], shapes: CityPolygon[], fill?: string, edge?: string, edgePx = 0, natural = false,
  ) => {
    if (shapes.length) batches.push({ layer, polygons: shapes, fill, edge, edgePx, natural })
  }
  const lines = (
    layer: 'roads' | 'water', paths: CityLine[], color: string, extraPx = 0, minPx = 0,
  ) => {
    if (paths.length) batches.push({ layer, lines: paths, color, extraPx, minPx })
  }

  if (enabled('surroundings') && plan.surroundings) {
    // Green patches already have the clear colour.
    const farmland = plan.surroundings.farmland ?? []
    FARMLAND_FILLS.forEach((fill, tone) => {
      polygons('surroundings', farmland.filter(p => (p.tone ?? 0) % FARMLAND_FILLS.length === tone), fill)
    })
  }
  if (enabled('water')) {
    // The window cut closes the fill but is not a shoreline to ink.
    polygons('water', plan.hydrology?.ocean?.polygons ?? [], RIVER_FILL)
  }
  const blocks = enabled('landUse') || enabled('blockOutlines')
    ? (plan.blocks ?? []).map(b => ({ exterior: b.polygon })) : []
  if (enabled('landUse')) {
    polygons('landUse', blocks, mixHex(CITY_COLORS.residential.fill, PAPER, 0.66))
    for (const [use, group] of groupPolygons(plan.parcels ?? [], p => p.polygon)) {
      // The plan shows cadastral divisions. A plaza on the ground is one
      // continuous surface, drawn below the road and water passes.
      if (physical && use === 'plaza') {
        detail.push({ layer: 'landUse', polygons: group, fill: '#beb5a6', edgePx: 0, paving: true })
        continue
      }
      const colors = colorForUse(use)
      const fill = ['green', 'ecological', 'plaza', 'port'].includes(use)
        ? colors.fill : mixHex(colors.fill, PAPER, 0.48)
      polygons('landUse', group, fill, mixHex(colors.edge, PAPER, 0.35), 0.45,
        use === 'green' || use === 'ecological')
    }
  }
  if (enabled('buildings')) {
    for (const [use, group] of groupPolygons(plan.buildings ?? [], b => b.footprint)) {
      const colors = colorForUse(use)
      polygons('buildings', group, colors.fill, colors.edge, 0.3)
    }
  }
  if (enabled('blockOutlines')) polygons('blockOutlines', blocks, undefined, BLOCK_EDGE, 0.9)

  // The 3D view bakes only the background. Keep the road-to-bridge
  // stack in its original order when drawing it directly on the ground.
  batches = detail
  if (enabled('roads')) {
    const recipe = plan.recipe
    const defaults = {
      street: Number(recipe?.street_width_m) || 8,
      collector: Number(recipe?.collector_street_width_m) || 10,
      main: Number(recipe?.main_street_width_m) || 14,
    }
    for (const cls of ROAD_ORDER) {
      const widthM = Number(plan.streets?.classes?.[cls]?.width_m) || defaults[cls]
      const roads = (plan.streets?.lines ?? [])
        .filter(line => (line.class ?? 'street') === cls && line.points?.length >= 2)
        .map(line => ({ points: line.points, widthM, avenue: cls === 'main' && !line.rural_connector }))
      lines('roads', roads, cls === 'main' ? MAIN_CASING : STREET_CASING, 1.6)
      lines('roads', roads, cls === 'main' ? MAIN_FILL : STREET_FILL, 0, 1.2)
    }
  }
  if (enabled('landUse') && plan.port?.facilities?.length) {
    polygons('landUse', plan.port.facilities.map(f => ({ exterior: f.polygon })),
      CITY_COLORS.port.fill, CITY_COLORS.port.edge, 0.8)
  }
  if (enabled('water')) {
    const rivers: CityLine[] = []
    for (const river of plan.hydrology?.rivers ?? []) {
      if (!river.points_m || river.points_m.length < 2) continue
      const { points, widths } = smoothRiver(river.points_m, river.width_m ?? [])
      rivers.push({ points, widthM: widths.map(w => Math.max(w, 2)) })
    }
    // The channel centreline can continue across a lake. Cover the river
    // casing with the lake, then connect the fills across the shoreline.
    lines('water', rivers, RIVER_EDGE, 1.4)
    polygons('water', plan.hydrology?.lakes?.polygons ?? [], RIVER_FILL, RIVER_EDGE, 0.5)
    lines('water', rivers, RIVER_FILL)
  }
  const bridges = (plan.bridges ?? []).map(bridge => {
    const angle = ((bridge.angle_deg ?? 0) * Math.PI) / 180
    const ux = Math.cos(angle)
    const uy = Math.sin(angle)
    const hl = (bridge.length_m ?? 24) / 2
    const hw = (bridge.width_m ?? 8) / 2
    const [cx, cy] = bridge.center
    const corner = (x: number, y: number): CityPoint => [cx + ux * x - uy * y, cy + uy * x + ux * y]
    return { exterior: [corner(hl, hw), corner(hl, -hw), corner(-hl, -hw), corner(-hl, hw)] }
  })
  polygons('bridges', bridges, BRIDGE_FILL, BRIDGE_EDGE, 0.8)
  return { base, detail }
}

function groupPolygons<T extends { use: string }>(items: T[], ringOf: (item: T) => CityPoint[]) {
  const groups = new Map<string, CityPolygon[]>()
  for (const item of items) {
    const exterior = ringOf(item)
    if (!exterior || exterior.length < 3) continue
    const use = item.use ?? 'residential'
    const group = groups.get(use) ?? []
    group.push({ exterior })
    groups.set(use, group)
  }
  return groups
}

function drawPolygons(ctx: CanvasRenderingContext2D, batch: PolygonBatch, px: number) {
  if (batch.fill) ctx.fillStyle = batch.fill
  if (batch.edge) {
    ctx.strokeStyle = batch.edge
    ctx.lineWidth = batch.edgePx * px
  }
  // Keep compound paths short in Chromium, but never separate holes from their exterior.
  for (let start = 0; start < batch.polygons.length; start += RINGS_PER_PATH) {
    ctx.beginPath()
    const end = Math.min(start + RINGS_PER_PATH, batch.polygons.length)
    for (let i = start; i < end; i++) {
      const { exterior, holes } = batch.polygons[i]
      if (!exterior || exterior.length < 3) continue
      traceRing(ctx, exterior)
      for (const hole of holes ?? []) if (hole.length >= 3) traceRing(ctx, hole)
    }
    if (batch.fill) ctx.fill('evenodd')
    if (batch.edge) ctx.stroke()
  }
}

function drawLines(ctx: CanvasRenderingContext2D, batch: LineBatch, px: number) {
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = batch.color
  for (const { points, widthM } of batch.lines) {
    if (typeof widthM === 'number') {
      ctx.lineWidth = Math.max(widthM + batch.extraPx * px, batch.minPx * px)
      ctx.beginPath()
      ctx.moveTo(...points[0])
      for (let i = 1; i < points.length; i++) ctx.lineTo(...points[i])
      ctx.stroke()
    } else {
      for (let i = 1; i < points.length; i++) {
        ctx.lineWidth = widthM[i - 1] + batch.extraPx * px
        ctx.beginPath()
        ctx.moveTo(...points[i - 1])
        ctx.lineTo(...points[i])
        ctx.stroke()
      }
    }
  }
}

/** Orient cultivation along the longer axis of each field. Both the baked
 * headlands and the close-up material use this axis, independent of zoom. */
export function fieldLayout({ exterior }: CityPolygon) {
  let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity
  for (const [x, y] of exterior) {
    west = Math.min(west, x)
    east = Math.max(east, x)
    south = Math.min(south, y)
    north = Math.max(north, y)
  }
  return { west, east, south, north, alongEast: east - west >= north - south }
}

const FIELD_PALETTE = ['#adb964', '#c4bc6a', '#98ae61', '#d6bf77', '#b7bc72']

// A context polygon can contain a whole continuous belt of cropland.
// Break it up visually without inserting boundaries into the city plan.
function paintCropStrips(ctx: CanvasRenderingContext2D, length: number, width: number, variant: number) {
  const spacing = 7 + variant % 4
  const strip = spacing * 12
  for (let y = 0; y < width; y += strip) {
    const run = strip * (1.5 + ((variant + y) % 5) * 0.25)
    for (let x = 0; x < length; x += run) {
      const index = (variant + Math.round(x / run) * 3 + y / strip) % FIELD_PALETTE.length
      ctx.fillStyle = FIELD_PALETTE[index]
      ctx.fillRect(x, y, run, strip)
      ctx.fillStyle = 'rgba(91, 83, 33, 0.42)'
      ctx.fillRect(x, y, run, 2)
      ctx.fillRect(x, y, 2, strip)
    }
  }
  for (let y = 3, i = 0; y < width; y += spacing, i++) {
    ctx.fillStyle = i % 2 ? 'rgba(255,244,171,0.14)' : 'rgba(69,94,32,0.10)'
    ctx.fillRect(0, y, length, spacing * 0.72)
    if (i % 4 === 0) {
      ctx.fillStyle = 'rgba(120,89,46,0.32)'
      ctx.fillRect(0, y, length, 1.6)
    }
  }
}

function drawFields(ctx: CanvasRenderingContext2D, fields: CityPolygon[], px: number, mask?: CanvasRenderingContext2D) {
  for (const field of fields) {
    if (field.exterior.length < 3) continue
    const { west, east, south, north, alongEast } = fieldLayout(field)
    // Red keeps the parcel occupied. Green distinguishes ordinary hard surfaces
    // from fields and blue records the row direction for the detail shader.
    if (mask) drawPolygons(mask, { polygons: [field], fill: alongEast ? '#f0f' : '#f00', edgePx: 0 }, px)
    const variant = Math.abs(Math.round(west * 17 + south * 31))
    ctx.save()
    ctx.beginPath()
    traceRing(ctx, field.exterior)
    for (const hole of field.holes ?? []) if (hole.length >= 3) traceRing(ctx, hole)
    ctx.clip('evenodd')
    ctx.translate(alongEast ? west : east, south)
    if (!alongEast) ctx.rotate(Math.PI / 2)
    const length = alongEast ? east - west : north - south
    const width = alongEast ? north - south : east - west
    paintCropStrips(ctx, length, width, variant)
    ctx.lineJoin = 'round'
    ctx.lineWidth = Math.max(3, px * 1.4)
    ctx.strokeStyle = 'rgba(92, 92, 41, 0.55)'
    ctx.stroke()
    ctx.restore()
  }
}

export function drawCityPlan(
  ctx: CanvasRenderingContext2D,
  plan: CityPlan,
  viewport: CityViewport,
  width: number,
  height: number,
  layers: CityLayerVisibility,
  batches = cityBatches(plan, layers),
): void {
  ctx.save()
  ctx.fillStyle = cityBackground(plan, layers)
  ctx.fillRect(0, 0, width, height)
  ctx.translate(width / 2, height / 2)
  ctx.scale(viewport.scale, -viewport.scale)
  ctx.translate(-viewport.centerX, -viewport.centerY)
  const px = 1 / viewport.scale
  for (const batch of batches) {
    if (batch.layer === 'surroundings' && 'polygons' in batch) drawFields(ctx, batch.polygons, px)
    else if ('polygons' in batch) drawPolygons(ctx, batch, px)
    else drawLines(ctx, batch, px)
  }
  ctx.restore()
}

export function cityGroundLayers(plan: CityPlan) {
  return cityBatchGroups(plan, { ...DEFAULT_CITY_LAYERS, buildings: false }, true)
}

/** Locate a single inlay near the town centre. Use a two-metre mask only
 * during setup, without adding a texture to either renderer. */
export function plazaInlay(detail: CityBatch[]): [number, number, number] {
  const batch = detail.find(b => 'polygons' in b && b.paving)
  if (!batch || !('polygons' in batch)) return [0, 0, 0]
  const canvas = document.createElement('canvas')
  const size = 128
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(0.5, 0, 0, 0.5, size / 2, size / 2)
  drawPolygons(ctx, batch, 2)
  ctx.globalCompositeOperation = 'destination-out'
  for (const b of detail) {
    if ('lines' in b) drawLines(ctx, b, 2)
    else if (b !== batch) drawPolygons(ctx, b, 2)
  }
  const [x, y, width] = inlaySite(ctx.getImageData(0, 0, size, size).data, size)
  return [x * 2 - size, y * 2 - size, width < 6 ? 0 : Math.min(11, width * 0.69)]
}

/** The local plan's apron ends at the generated field extent. Regional exit
 *  roads can extend tens of km beyond it and must not set the texture scale. */
export function cityGroundBounds(plan: CityPlan): CityBounds {
  const b = cityPlanBounds(plan)
  const extent = plan.surroundings?.extent_m
  if (!extent) return squareBounds(b)
  const half = Math.max(extent, -b.minX, b.maxX, -b.minY, b.maxY)
  return { minX: -half, maxX: half, minY: -half, maxY: half }
}

/** The fields stop at their own sampling window, even when the padded
 * town bounds extend beyond it. Only soften the colour, so a fading
 * cultivated parcel still excludes wild trees. */
function fadeFields(ctx: CanvasRenderingContext2D, extent: number) {
  ctx.save()
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'destination-in'
  for (const [x, y] of [[extent, 0], [0, extent]]) {
    const fade = ctx.createLinearGradient(-x, -y, x, y)
    fade.addColorStop(0, 'transparent')
    fade.addColorStop(0.15, 'white')
    fade.addColorStop(0.85, 'white')
    fade.addColorStop(1, 'transparent')
    ctx.fillStyle = fade
    ctx.fillRect(-extent, -extent, 2 * extent, 2 * extent)
  }
  ctx.restore()
}

/** Paint colour and occupancy with identical geometry. Black parks reopen
 *  block interiors before buildings, roads, port structures and water. */
export function renderCityGround(plan: CityPlan, size = 2048) {
  const bounds = cityGroundBounds(plan)
  const px = (bounds.maxX - bounds.minX) / size
  const surface = (read: boolean) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const ctx = canvas.getContext('2d', { willReadFrequently: read })!
    ctx.setTransform(1 / px, 0, 0, -1 / px, -bounds.minX / px, bounds.maxY / px)
    return ctx
  }
  const image = surface(false)
  const mask = surface(true)
  if (plan.surroundings?.green?.length) {
    image.globalAlpha = 0.1
    drawPolygons(image, { polygons: plan.surroundings.green, fill: NATURE_FILL, edgePx: 0 }, px)
  }
  const { base, detail } = cityBatchGroups(plan, DEFAULT_CITY_LAYERS, true)
  const batches = base.concat(detail)
  image.globalAlpha = 0.78
  for (const batch of batches) {
    if (batch.layer === 'surroundings' && 'polygons' in batch) drawFields(image, batch.polygons, px, mask)
  }
  if (plan.surroundings?.extent_m) fadeFields(image, plan.surroundings.extent_m)
  image.globalAlpha = 1
  for (const batch of batches) {
    if (batch.layer === 'surroundings') continue
    if ('polygons' in batch) {
      if (batch.layer !== 'buildings') drawPolygons(image, batch, px)
      // Red excludes wild vegetation, green distinguishes built land from
      // fields, blue distinguishes ordinary built land from paving.
      const fill = batch.natural ? 'black' : batch.paving ? '#ffff00' : 'white'
      drawPolygons(mask, { polygons: batch.polygons, fill, edgePx: 0 }, px)
    } else {
      drawLines(image, batch, px)
      drawLines(mask, { ...batch, color: 'white' }, px)
    }
  }
  // Fade cropped roads, coastlines and field edges into the globe. Keep
  // the built-up area (including village centres) fully opaque.
  const core = cityPlanBounds(plan)
  if (plan.surroundings?.extent_m) {
    image.globalCompositeOperation = 'destination-in'
    image.globalAlpha = 1
    for (const [x, y, low, high] of [
      [bounds.maxX, 0, core.minX, core.maxX],
      [0, bounds.maxY, core.minY, core.maxY],
    ]) {
      const extent = x || y
      const fade = image.createLinearGradient(-x, -y, x, y)
      fade.addColorStop(0, 'transparent')
      fade.addColorStop(Math.min(0.15, (extent + low) / (2 * extent)), 'white')
      fade.addColorStop(Math.max(0.85, (extent + high) / (2 * extent)), 'white')
      fade.addColorStop(1, 'transparent')
      image.fillStyle = fade
      image.fillRect(bounds.minX, bounds.minY, 2 * extent, 2 * extent)
    }
  }
  // Only one byte per texel survives on the CPU for scatter lookups.
  const rgba = mask.getImageData(0, 0, size, size).data
  const occupancy = new Uint8Array(size * size)
  for (let i = 0; i < occupancy.length; i++) {
    occupancy[i] = Math.round(rgba[4 * i] * rgba[4 * i + 3] / 255)
  }
  return { bounds, image: image.canvas, mask: mask.canvas, occupancy, batches, inlay: plazaInlay(detail) }
}
