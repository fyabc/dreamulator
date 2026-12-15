/**
 * Single-source TD window planning: conditioning side, tile covering and the
 * browser stage grids, rectangle-native (tiles stay square, the mosaic is M×N).
 *
 * Absorbs `terrainConditions.terrainConditionSide` and
 * `terrainTiles.coveringTiles/makeGlobalTerrainPlan/makeTerrainPlan`. The server
 * repository's `window_tiles` coverage mirrors `windowPlan`/`tileRanges` in numpy
 * (pinned by parity). Consumed by the browser directly and by Python via the Node
 * bridge for plan validation.
 */

import { recipe } from './tdRecipe.ts'
import {
  type CellOrigin,
  type RefinementChart,
  boundaryWeights,
  latlonToCell,
  makeGlobalGrid,
  selectChart,
  aeqInverse,
} from './tdGeometry.ts'

export interface Rect {
  top: number
  left: number
  bottom: number
  right: number
}

export interface Tile {
  row: number
  col: number
}

export function square(top: number, left: number, size: number): Rect {
  return { top, left, bottom: top + size, right: left + size }
}

export function rect(top: number, left: number, height: number, width: number): Rect {
  return { top, left, bottom: top + height, right: left + width }
}

/**
 * Coarse-cell side for one axis: half-to-even rounding of span/coarse, floored at
 * 2 (port of `terrainConditions.terrainConditionSide`). Per axis for rectangles.
 */
export function conditionSide(spanKm: number, coarseKm: number): number {
  if (!Number.isFinite(spanKm) || spanKm <= 0) throw new Error('Invalid TD conditioning span')
  const cells = spanKm / coarseKm
  const lower = Math.floor(cells)
  const nearest = cells - lower === 0.5 ? lower + (lower % 2) : Math.round(cells)
  return Math.max(2, nearest)
}

export interface WindowSpec {
  lat: number
  lon: number
  spanXKm: number
  spanYKm: number
  radiusKm: number
}

/**
 * Both spans positive and below the antipode. The grid uses a single isotropic
 * pitch (spanX/nX); the y extent snaps to nY whole pixels, so spanY may differ
 * from nY*pitch by at most half a pixel. Reject genuinely anisotropic requests.
 */
export function validateWindow(w: WindowSpec, nX?: number, nY?: number): void {
  const limit = Math.PI * w.radiusKm
  for (const span of [w.spanXKm, w.spanYKm]) {
    if (!Number.isFinite(span) || span <= 0 || span >= limit) {
      throw new Error('Window span must be positive and below the antipode')
    }
  }
  if (nX !== undefined && nY !== undefined && nX > 0 && nY > 0) {
    const pitch = w.spanXKm / nX
    if (Math.abs(w.spanYKm - nY * pitch) > pitch / 2 + 1e-6) {
      throw new Error('Rectangular window must keep isotropic pixel pitch (spanY snaps to nY whole pixels)')
    }
  }
}

export function coveringTiles(rect: Rect, size: number, stride: number): Tile[] {
  const result: Tile[] = []
  for (let row = Math.floor((rect.top - size) / stride) + 1; row * stride < rect.bottom; row++) {
    for (let col = Math.floor((rect.left - size) / stride) + 1; col * stride < rect.right; col++) {
      result.push({ row, col })
    }
  }
  return result
}

export const tileKey = ({ row, col }: Tile): string => `${row},${col}`
export const unionTiles = (tiles: Tile[]): Tile[] =>
  [...new Map(tiles.map((tile) => [tileKey(tile), tile])).values()]

const stage = recipe.browserStage
const latentArea = ({ row, col }: Tile): Rect =>
  square(row * stage.latentStride, col * stage.latentStride, stage.tileSize)
const coarseArea = ({ row, col }: Tile): Rect => square(row - 1, col - 1, 4)
const decoderInputArea = ({ row, col }: Tile): Rect =>
  square(
    (row * stage.decoderStride) / stage.latentScale,
    (col * stage.decoderStride) / stage.latentScale,
    stage.decoderSize / stage.latentScale,
  )

export interface StagePlan {
  sizeX: number
  sizeY: number
  inputSizeX: number
  inputSizeY: number
  totals: { coarse: number; base: number; decoder: number }
  padded: Rect
  low: Rect
  decoder: Tile[]
  final: Tile[]
  initial: Tile[]
  coarse: Tile[]
}

/**
 * Browser three-stage tile grids over a rectangular window. Tiles stay square
 * (tileSize/decoderSize); only the covering rects grow per axis. Generalises
 * `terrainTiles.makeGlobalTerrainPlan` to inputSizeX ≠ inputSizeY.
 */
export function makeStagePlan(
  originRowPx: number,
  originColPx: number,
  inputSizeX: number,
  inputSizeY: number,
): StagePlan {
  const ppc = recipe.pixelsPerCell
  const sizeX = inputSizeX * ppc
  const sizeY = inputSizeY * ppc
  const pad = stage.synthesisPaddingCells * stage.latentScale
  const padded = rect(originRowPx - pad, originColPx - pad, sizeY + 2 * pad, sizeX + 2 * pad)
  const low = rect(
    padded.top / stage.latentScale,
    padded.left / stage.latentScale,
    (padded.bottom - padded.top) / stage.latentScale,
    (padded.right - padded.left) / stage.latentScale,
  )
  const decoder = coveringTiles(padded, stage.decoderSize, stage.decoderStride)
  const final = unionTiles(
    [...decoder.map(decoderInputArea), low].flatMap((r) => coveringTiles(r, stage.tileSize, stage.latentStride)),
  )
  const initial = unionTiles(final.flatMap((tile) => coveringTiles(latentArea(tile), stage.tileSize, stage.latentStride)))
  const coarse = unionTiles(initial.flatMap((tile) => coveringTiles(coarseArea(tile), stage.tileSize, stage.coarseStride)))
  return {
    sizeX,
    sizeY,
    inputSizeX,
    inputSizeY,
    totals: { coarse: coarse.length, base: initial.length + final.length, decoder: decoder.length },
    padded,
    low,
    decoder,
    final,
    initial,
    coarse,
  }
}

export interface WindowPlan {
  nX: number
  nY: number
  pitchKm: number
  origin: CellOrigin
  charts: string[]
  inputSizeX: number
  inputSizeY: number
}

/**
 * Repository-facing window plan: output pixel counts (isotropic pitch), the global
 * cell origin of the top-left corner, and the charts whose boundary weight is
 * non-zero over the window. `outputPxX/Y` override the natural span/pitch counts.
 */
export function windowPlan(
  w: WindowSpec,
  coarseKm: number,
  opts: { outputPxX?: number; outputPxY?: number; pixelsPerCell?: number; tileCells?: number } = {},
): WindowPlan {
  const ppc = opts.pixelsPerCell ?? recipe.pixelsPerCell
  const pxKm = coarseKm / ppc
  const nX = opts.outputPxX ?? Math.max(32, Math.round(w.spanXKm / pxKm))
  const pitch = w.spanXKm / nX
  const nY = opts.outputPxY ?? Math.max(32, Math.round(w.spanYKm / pitch))
  validateWindow(w, nX, nY)
  const charts = makeGlobalGrid(w.radiusKm, coarseKm)
  const primary = selectChart(charts, w.lat)
  const topLeft = aeqInverse(w.lat, w.lon, w.radiusKm, -w.spanXKm / 2, w.spanYKm / 2)
  const cell = latlonToCell(primary, topLeft.lat, topLeft.lon)
  const origin = { row: Math.floor(cell.row), col: Math.floor(cell.col) }
  // Charts active anywhere over the window's latitude range (boundary band > 0).
  const latTop = aeqInverse(w.lat, w.lon, w.radiusKm, 0, w.spanYKm / 2).lat
  const latBottom = aeqInverse(w.lat, w.lon, w.radiusKm, 0, -w.spanYKm / 2).lat
  const active = charts
    .filter((chart) => {
      const lo = boundaryWeights(latBottom, w.radiusKm)[chart.chartId] ?? 0
      const hi = boundaryWeights(latTop, w.radiusKm)[chart.chartId] ?? 0
      const mid = boundaryWeights(w.lat, w.radiusKm)[chart.chartId] ?? 0
      return Math.max(lo, hi, mid) > 1e-6
    })
    .map((chart) => chart.chartId)
  return {
    nX,
    nY,
    pitchKm: w.spanXKm / nX,
    origin,
    charts: active,
    inputSizeX: conditionSide(w.spanXKm, coarseKm),
    inputSizeY: conditionSide(w.spanYKm, coarseKm),
  }
}

/**
 * Scalar reference for the repository tile coverage of one chart: the inclusive
 * tile row/col ranges covering `nXcells × nYcells` coarse cells starting at
 * `origin`, with periodic column wrap for belts. Mirrors `window_tiles` in numpy.
 */
export function tileRanges(
  chart: RefinementChart,
  origin: CellOrigin,
  nXcells: number,
  nYcells: number,
  tileCells: number,
): { rowLo: number; rowHi: number; colLo: number; colHi: number; nTilesX: number } {
  const nTilesX = chart.width / tileCells
  const rowLo = Math.floor(origin.row / tileCells)
  const rowHi = Math.floor((origin.row + nYcells - 1) / tileCells)
  const colLo = Math.floor(origin.col / tileCells)
  const colHi = Math.floor((origin.col + nXcells - 1) / tileCells)
  return { rowLo, rowHi, colLo, colHi, nTilesX }
}