import type { SettlementDocument, SettlementFunction, SettlementRecord, SettlementTier } from '../../api/settlements'

import { cubeCellId, type CubeSimulationGrid } from './cubeProjection'

/** A settlement's persisted cell ID only addresses its source mesh. */
export function settlementCell(record: SettlementRecord, grid?: CubeSimulationGrid) {
  return grid ? cubeCellId(grid, record.lon, record.lat) : record.cell_id
}

export function settlementsByCell(doc: SettlementDocument | null, planet: string | undefined, grid?: CubeSimulationGrid) {
  const groups = new Map<number, SettlementRecord[]>()
  if (!doc || doc.planet.id !== planet) return groups
  for (const record of doc.settlements) {
    const id = settlementCell(record, grid)
    if (id < 0) continue
    const group = groups.get(id)
    if (group) group.push(record)
    else groups.set(id, [record])
  }
  return groups
}

export const SETTLEMENT_MARKER_LIMIT = 1800
export const SETTLEMENT_LABEL_LIMIT = 80

export const SETTLEMENT_FUNCTION_ORDER: readonly SettlementFunction[] = ['admin', 'port', 'farm', 'mine']

const TIER_RANK: Record<SettlementTier, number> = {
  hamlet: 1,
  village: 2,
  town: 3,
  city: 4,
  metropolis: 5,
}

export const SETTLEMENT_TIER_ORDER: readonly SettlementTier[] = [
  'metropolis', 'city', 'town', 'village', 'hamlet',
]

// Outer radii chosen so the filled silhouette area of each tier stays clearly
// larger than the tier below it even though the square (city) encloses more
// area than the five-point star (metropolis) at the same radius.
const TIER_RADIUS: Record<SettlementTier, number> = {
  hamlet: 2.2,
  village: 3.5,
  town: 5,
  city: 6.6,
  metropolis: 12,
}

export type SettlementMarkerShape = 'circle' | 'diamond' | 'triangle' | 'square' | 'star'

const TIER_SHAPE: Record<SettlementTier, SettlementMarkerShape> = {
  hamlet: 'circle',
  village: 'diamond',
  town: 'triangle',
  city: 'square',
  metropolis: 'star',
}

export function settlementRankForTier(tier: SettlementTier): number {
  return TIER_RANK[tier] ?? 1
}

export const SETTLEMENT_FUNCTION_COLORS: Record<SettlementFunction, string> = {
  admin: '#f6c453',
  port: '#38bdf8',
  farm: '#7bc96f',
  mine: '#e5a54b',
}

export function settlementTierRank(tier: SettlementTier): number {
  return TIER_RANK[tier] ?? 1
}

/** Zoom-dependent level of detail.  Larger circles appear earlier. */
export function settlementMinRankForZoom(zoom: number): number {
  if (zoom < 2) return 5
  if (zoom < 3.5) return 4
  if (zoom < 6) return 3
  if (zoom < 10) return 2
  return 1
}

export function settlementMarkerRadius(tier: SettlementTier): number {
  return TIER_RADIUS[tier] ?? 2.2
}

export function settlementMarkerShape(tier: SettlementTier): SettlementMarkerShape {
  return TIER_SHAPE[tier] ?? 'circle'
}

/** Closed polygon outline for one marker; every tier gets a distinct silhouette. */
export function settlementMarkerPolygon(
  tier: SettlementTier,
  x: number,
  y: number,
  radius: number,
): Array<[number, number]> {
  const shape = settlementMarkerShape(tier)
  const points: Array<[number, number]> = []
  if (shape === 'circle') {
    const n = 14
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2
      points.push([x + Math.cos(a) * radius, y + Math.sin(a) * radius])
    }
    return points
  }
  if (shape === 'diamond') {
    return [[x, y - radius], [x + radius, y], [x, y + radius], [x - radius, y]]
  }
  if (shape === 'triangle') {
    return [
      [x, y - radius * 1.12],
      [x + radius * 1.02, y + radius * 0.78],
      [x - radius * 1.02, y + radius * 0.78],
    ]
  }
  if (shape === 'square') {
    const half = radius * 0.84
    return [
      [x - half, y - half],
      [x + half, y - half],
      [x + half, y + half],
      [x - half, y + half],
    ]
  }
  // Five-point star for metropolises.
  const inner = radius * 0.46
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5
    const r = i % 2 === 0 ? radius : inner
    points.push([x + Math.cos(a) * r, y + Math.sin(a) * r])
  }
  return points
}

export function settlementMarkerSvgPoints(
  tier: SettlementTier,
  x: number,
  y: number,
  radius: number,
): string {
  return settlementMarkerPolygon(tier, x, y, radius)
    .map(([px, py]) => `${px.toFixed(2)},${py.toFixed(2)}`)
    .join(' ')
}

export function settlementMarkerColor(record: SettlementRecord): string {
  return SETTLEMENT_FUNCTION_COLORS[record.primary_function] ?? SETTLEMENT_FUNCTION_COLORS.farm
}

export interface ProjectedSettlementMarker {
  record: SettlementRecord
  x: number
  y: number
  radius: number
  color: string
}

/** Globe overlay LOD from camera distance (planet radii; 2.8 = overview). */
export function settlementMinRankForGlobeDistance(distance: number): number {
  if (distance >= 2.6) return 5
  if (distance >= 2.2) return 4
  if (distance >= 1.8) return 3
  if (distance >= 1.45) return 2
  return 1
}

/** Whether a settlement passes the primary-function filter; null means all functions. */
export function settlementMatchesFunction(
  record: SettlementRecord,
  functions: readonly SettlementFunction[] | null | undefined,
): boolean {
  return !functions || functions.includes(record.primary_function)
}

/** Tier rank from which name labels are drawn at a 2D map zoom. */
export function settlementLabelRankForZoom(zoom: number): number {
  if (zoom < 3) return 5
  if (zoom < 6) return 4
  if (zoom < 12) return 3
  if (zoom < 20) return 2
  return 1
}

/** Tier rank from which name labels are drawn at a globe camera distance. */
export function settlementLabelRankForGlobeDistance(distance: number): number {
  if (distance >= 2.4) return 5
  if (distance >= 2.0) return 4
  if (distance >= 1.6) return 3
  if (distance >= 1.3) return 2
  return 1
}

export function settlementLabelLimitForZoom(zoom: number): number {
  if (zoom < 2.5) return 24
  if (zoom < 5) return 40
  return SETTLEMENT_LABEL_LIMIT
}

export function settlementLabelLimitForGlobeDistance(distance: number): number {
  if (distance >= 2.4) return 24
  if (distance >= 1.8) return 40
  return SETTLEMENT_LABEL_LIMIT
}

/** Select markers that get a name label: sparse by tier, selected kept, capped. */
export function settlementLabelMarkers(
  markers: readonly ProjectedSettlementMarker[],
  minRank: number,
  selectedId: string | null = null,
  limit = SETTLEMENT_LABEL_LIMIT,
): ProjectedSettlementMarker[] {
  const eligible = markers.filter((marker) =>
    marker.record.id === selectedId || settlementTierRank(marker.record.tier) >= minRank)
  if (eligible.length <= limit) return eligible
  const selected = selectedId ? eligible.find((marker) => marker.record.id === selectedId) : undefined
  const rest = eligible.filter((marker) => marker !== selected).slice(0, Math.max(0, limit - (selected ? 1 : 0)))
  return selected ? [selected, ...rest] : rest
}

// Use the same CSS font for SVG, canvas and explorer buttons, including
// measurement. Marker fill continues to identify economic function.
function labelStyle(size: number, weight: number, color: string) {
  return { size, color, font: `${weight} ${size}px system-ui, sans-serif`, half: Math.ceil(size / 2) + 3 }
}
const labelStyles: Record<SettlementTier, ReturnType<typeof labelStyle>> = {
  metropolis: labelStyle(18, 700, '#ffe6a8'),
  city: labelStyle(15, 650, '#ffffff'),
  town: labelStyle(13, 550, '#e0f2ff'),
  village: labelStyle(12, 500, '#cfe0eb'),
  hamlet: labelStyle(11, 400, '#c0d0da'),
}

export function settlementLabelStyle(tier: string) {
  return Object.prototype.hasOwnProperty.call(labelStyles, tier) ? labelStyles[tier as SettlementTier] : labelStyles.town
}

export function labelMeasure() {
  let ctx: CanvasRenderingContext2D | null = null
  const widths = new Map<string, number>()
  return (text: string, font: string) => {
    const key = font + ':' + text
    const cached = widths.get(key)
    if (cached !== undefined) return cached
    ctx ??= document.createElement('canvas').getContext('2d')!
    ctx.font = font
    const width = Math.ceil(ctx.measureText(text).width)
    if (widths.size >= 1024) widths.clear()
    widths.set(key, width)
    return width
  }
}

export interface SettlementLabel {
  marker: ProjectedSettlementMarker
  text: string
  left: number
  right: number
  y: number
  style: ReturnType<typeof labelStyle>
}

/** Markers arrive in priority order. Reserve the selection and keep labels
 * clear of other names and symbols, including the ones below the text LOD. */
export function placeSettlementLabels(
  markers: ProjectedSettlementMarker[], width: number, height: number, selectedId: string | null,
  label: (row: SettlementRecord) => string, measure: (text: string, font: string) => number,
  symbols = markers,
) {
  const placed: SettlementLabel[] = []
  const hidden = new Set<ProjectedSettlementMarker>()
  const selected = markers.find(m => m.record.id === selectedId)
  const order = selected ? [selected, ...markers.filter(m => m !== selected)] : markers
  for (const marker of order) {
    if (hidden.has(marker)) continue
    const { x, y, radius, record } = marker
    const style = settlementLabelStyle(record.tier)
    const text = label(record)
    const size = measure(text, style.font)
    const gap = radius + (marker === selected ? 7 : 5)
    const candidates = [[x + gap, y], [x - gap - size, y]]
    const priority = marker === selected || settlementTierRank(record.tier) >= 4
    if (priority) {
      const left = Math.max(2, Math.min(width - size - 2, x - size / 2))
      candidates.push([left, y - gap - style.half], [left, y + gap + style.half])
    }
    let best: SettlementLabel | undefined
    let displaced: ProjectedSettlementMarker[] = []
    positions: for (const [left, cy] of candidates) {
      const right = left + size
      if (left < 2 || right > width - 2 || cy < style.half || cy > height - style.half) continue
      if (placed.some(b => Math.abs(b.y - cy) < b.style.half + style.half + 2 &&
        left < b.right + 5 && right > b.left - 5)) continue
      // Prefer a free side. In a dense area a major town's name can take
      // the place of smaller symbols, never another label or a selected dot.
      const conflicts: ProjectedSettlementMarker[] = []
      for (const other of symbols) {
        if (other === marker || Math.abs(other.y - cy) >= other.radius + style.half + 2 ||
          left >= other.x + other.radius + 3 || right <= other.x - other.radius - 3 || hidden.has(other)) continue
        if (!priority || other === selected || (marker !== selected &&
          settlementTierRank(other.record.tier) >= settlementTierRank(record.tier))) continue positions
        conflicts.push(other)
        if (best && conflicts.length >= displaced.length) continue positions
      }
      best = { marker, text, left, right, y: cy, style }
      displaced = conflicts
      if (!conflicts.length) break
    }
    if (!best) continue
    placed.push(best)
    for (const other of displaced) hidden.add(other)
  }
  return { names: placed, markers: hidden.size ? symbols.filter(m => !hidden.has(m)) : symbols }
}

function prioritizeMarkers(markers: ProjectedSettlementMarker[], selectedId: string | null, declutter: boolean) {
  markers.sort((a, b) => (
    settlementTierRank(b.record.tier) - settlementTierRank(a.record.tier)
    || b.record.population - a.record.population
    || a.record.id.localeCompare(b.record.id)
  ))
  // Select in population order. Reserve the active place first, even if a
  // bigger settlement in the same environmental cell would conceal it.
  if (declutter) {
    const selected = markers.find(m => m.record.id === selectedId)
    const visible: ProjectedSettlementMarker[] = selected ? [selected] : []
    const buckets = new Map<number, ProjectedSettlementMarker[]>()
    const pitch = 2 * Math.max(...Object.values(TIER_RADIUS)) * 1.55 + 4
    const key = (x: number, y: number) => x + y * 65536
    const touches = (m: ProjectedSettlementMarker, other: ProjectedSettlementMarker) =>
      (m.x - other.x) ** 2 + (m.y - other.y) ** 2 < (m.radius + other.radius + 4) ** 2
    candidate: for (const m of markers) {
      if (selected && touches(m, selected)) continue
      const i = Math.floor(m.x / pitch), j = Math.floor(m.y / pitch)
      for (let y = j - 1; y <= j + 1; y++) {
        for (let x = i - 1; x <= i + 1; x++) {
          if (buckets.get(key(x, y))?.some(other => touches(m, other))) continue candidate
        }
      }
      const bucket = buckets.get(key(i, j)) ?? []
      bucket.push(m)
      buckets.set(key(i, j), bucket)
      visible.push(m)
      if (visible.length >= SETTLEMENT_MARKER_LIMIT) break
    }
    return visible
  }
  if (markers.length > SETTLEMENT_MARKER_LIMIT) {
    const selected = selectedId && markers.find(m => m.record.id === selectedId)
    markers.length = SETTLEMENT_MARKER_LIMIT
    if (selected && !markers.includes(selected)) markers[markers.length - 1] = selected
  }
  return markers
}

export interface GlobeProjectionOut {
  x: number
  y: number
  edgeFade: number
}

export function projectGlobeSettlementMarkers(
  document: SettlementDocument | null | undefined,
  distance: number,
  project: (lon: number, lat: number, out: GlobeProjectionOut) => boolean,
  viewWidth: number,
  viewHeight: number,
  selectedId: string | null = null,
  minTierRank = 1,
  functions: readonly SettlementFunction[] | null = null,
): ProjectedSettlementMarker[] {
  if (!document || !document.settlements.length || viewWidth <= 0 || viewHeight <= 0) return []
  const minRank = Math.max(settlementMinRankForGlobeDistance(distance), minTierRank)
  const scale = Math.max(0.8, Math.min(1.55, 1.6 / Math.max(1.03, distance)))
  const out: GlobeProjectionOut = { x: 0, y: 0, edgeFade: 0 }
  const markers: ProjectedSettlementMarker[] = []
  for (const record of document.settlements) {
    const selected = record.id === selectedId
    if (!selected && (settlementTierRank(record.tier) < minRank || !settlementMatchesFunction(record, functions))) continue
    if (!project(record.lon, record.lat, out)) continue
    if (out.edgeFade < 0.04) continue
    if (!Number.isFinite(out.x) || !Number.isFinite(out.y)) continue
    if (out.x < -16 || out.y < -16 || out.x > viewWidth + 16 || out.y > viewHeight + 16) continue
    markers.push({
      record,
      x: out.x,
      y: out.y,
      radius: settlementMarkerRadius(record.tier) * scale,
      color: settlementMarkerColor(record),
    })
  }
  return prioritizeMarkers(markers, selectedId, Boolean(document.grid))
}

export function projectSettlementMarkers(
  document: SettlementDocument | null | undefined,
  zoom: number,
  project: (lon: number, lat: number) => { x: number; y: number },
  viewWidth: number,
  viewHeight: number,
  selectedId: string | null = null,
  minTierRank = 1,
  functions: readonly SettlementFunction[] | null = null,
): ProjectedSettlementMarker[] {
  if (!document || !document.settlements.length || viewWidth <= 0 || viewHeight <= 0) return []
  const minRank = Math.max(settlementMinRankForZoom(zoom), minTierRank)
  const markers: ProjectedSettlementMarker[] = []
  for (const record of document.settlements) {
    const selected = record.id === selectedId
    if (!selected && (settlementTierRank(record.tier) < minRank || !settlementMatchesFunction(record, functions))) continue
    const point = project(record.lon, record.lat)
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue
    if (point.x < -16 || point.y < -16 || point.x > viewWidth + 16 || point.y > viewHeight + 16) continue
    markers.push({
      record,
      x: point.x,
      y: point.y,
      radius: settlementMarkerRadius(record.tier),
      color: settlementMarkerColor(record),
    })
  }
  return prioritizeMarkers(markers, selectedId, Boolean(document.grid))
}

export function nearestSettlementMarker(
  markers: readonly ProjectedSettlementMarker[],
  x: number,
  y: number,
  thresholdPx = 10,
  names: readonly SettlementLabel[] = [],
): ProjectedSettlementMarker | null {
  const hit = names.find(n => x >= n.left - 2 && x <= n.right + 2 && Math.abs(n.y - y) <= n.style.half)
  if (hit) return hit.marker
  let best: ProjectedSettlementMarker | null = null
  let bestDistance = Infinity
  for (const marker of markers) {
    const distance = Math.hypot(marker.x - x, marker.y - y)
    if (distance > Math.max(thresholdPx, marker.radius + 5)) continue
    if (distance < bestDistance) {
      best = marker
      bestDistance = distance
    }
  }
  return best
}
