/**
 * Browser port of the server's five-chart global refinement grid
 * (`src/dreamulator/map/refinement_grid.py`). Keeping the same chart geometry
 * lets browser refinement anchor its TD tiles at global cell coordinates, so
 * overlapping windows and the server repository produce the same realization.
 */

export interface RefinementChart {
  chartId: string
  kind: 'belt' | 'polar_cap'
  radiusKm: number
  coarseKm: number
  paddedLatMinDeg: number
  paddedLatMaxDeg: number
  height: number
  width: number
  periodicX: boolean
  hemisphere: 1 | -1
}

export interface CellOrigin {
  row: number
  col: number
}

const BAND_EDGES: [number, number] = [25, 50]
const OVERLAP_DEG = 2.5
const TILE_STRIDE = 48

function alignBeltWidth(rawCells: number, stride: number) {
  return Math.max(stride, Math.round(rawCells / stride) * stride)
}

export function makeGlobalGrid(radiusKm: number, coarseKm: number): RefinementChart[] {
  const [low, high] = BAND_EDGES
  const kmPerDeg = Math.PI * radiusKm / 180
  const belt = (chartId: string, latMin: number, latMax: number, stdLat: number): RefinementChart => {
    const pMin = Math.max(-85, latMin - OVERLAP_DEG)
    const pMax = Math.min(85, latMax + OVERLAP_DEG)
    const height = Math.max(4, Math.round((pMax - pMin) * kmPerDeg / coarseKm))
    const circumference = 2 * Math.PI * radiusKm * Math.cos(stdLat * Math.PI / 180)
    return {
      chartId, kind: 'belt', radiusKm, coarseKm,
      paddedLatMinDeg: pMin, paddedLatMaxDeg: pMax,
      height, width: alignBeltWidth(circumference / coarseKm, TILE_STRIDE),
      periodicX: true, hemisphere: 1,
    }
  }
  const cap = (chartId: string, hemisphere: 1 | -1): RefinementChart => {
    const pEdge = Math.max(5, high - OVERLAP_DEG)
    const maxColatKm = (90 - pEdge) * Math.PI / 180 * radiusKm
    const half = Math.max(4, Math.ceil(maxColatKm / coarseKm))
    return {
      chartId, kind: 'polar_cap', radiusKm, coarseKm,
      paddedLatMinDeg: hemisphere > 0 ? pEdge : -90,
      paddedLatMaxDeg: hemisphere > 0 ? 90 : -pEdge,
      height: 2 * half, width: 2 * half,
      periodicX: false, hemisphere,
    }
  }
  const midStd = Math.acos(Math.sqrt(Math.cos(low * Math.PI / 180) * Math.cos(high * Math.PI / 180))) * 180 / Math.PI
  return [
    belt('eq', -low, low, 0),
    belt('mid_n', low, high, midStd),
    belt('mid_s', -high, -low, -midStd),
    cap('pole_n', 1),
    cap('pole_s', -1),
  ]
}

export function selectChart(charts: RefinementChart[], latDeg: number): RefinementChart {
  const [low, high] = BAND_EDGES
  const id = latDeg >= high ? 'pole_n' : latDeg <= -high ? 'pole_s'
    : latDeg >= low ? 'mid_n' : latDeg <= -low ? 'mid_s' : 'eq'
  return charts.find(chart => chart.chartId === id)!
}

export function latlonToCell(chart: RefinementChart, latDeg: number, lonDeg: number): CellOrigin {
  if (chart.kind === 'belt') {
    const span = chart.paddedLatMaxDeg - chart.paddedLatMinDeg
    return {
      row: (chart.paddedLatMaxDeg - latDeg) / span * chart.height - 0.5,
      col: (((lonDeg + 180) % 360 + 360) % 360) / 360 * chart.width - 0.5,
    }
  }
  const colatRad = (90 - chart.hemisphere * latDeg) * Math.PI / 180
  const rCells = colatRad * chart.radiusKm / chart.coarseKm
  const lonRad = lonDeg * Math.PI / 180
  const half = chart.width / 2
  return {
    row: half + chart.hemisphere * rCells * Math.cos(lonRad) - 0.5,
    col: half + rCells * Math.sin(lonRad) - 0.5,
  }
}

export function cellToLatlon(chart: RefinementChart, row: number, col: number): { lat: number; lon: number } {
  if (chart.kind === 'belt') {
    const span = chart.paddedLatMaxDeg - chart.paddedLatMinDeg
    return {
      lat: chart.paddedLatMaxDeg - ((row + 0.5) / chart.height) * span,
      lon: (((col + 0.5) % chart.width + chart.width) % chart.width) / chart.width * 360 - 180,
    }
  }
  const half = chart.width / 2
  const dx = col + 0.5 - half
  const dy = chart.hemisphere * (row + 0.5 - half)
  const rCells = Math.hypot(dx, dy)
  const colatDeg = rCells * chart.coarseKm / chart.radiusKm * 180 / Math.PI
  return {
    lat: chart.hemisphere * Math.min(90, Math.max(-90, 90 - colatDeg)),
    lon: Math.atan2(dx, dy) * 180 / Math.PI,
  }
}

/** Global cell origin of a selection's top-left corner, floored to whole cells. */
export function windowCellOrigin(window: { centerLat: number; centerLon: number; extentKmX: number; extentKmY: number; radiusKm: number },
  coarseKm: number, kmToLonLat: (x: number, y: number) => { lat: number; lon: number }): CellOrigin {
  const charts = makeGlobalGrid(window.radiusKm, coarseKm)
  const chart = selectChart(charts, window.centerLat)
  const topLeft = kmToLonLat(-window.extentKmX / 2, window.extentKmY / 2)
  const cell = latlonToCell(chart, topLeft.lat, topLeft.lon)
  return { row: Math.floor(cell.row), col: Math.floor(cell.col) }
}
