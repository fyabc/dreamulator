/**
 * Rough compute-time estimate for a refinement run, excluding model download.
 *
 * The reference curve is calibrated on the measured local runs recorded in the
 * region-refinement plan (RTX 3060 Laptop, torch, compiled): 13.8 s at 120 km
 * and 37.3 s at 250 km, i.e. ~span^1.36. Device throughput scales that curve.
 */

export type EstimateBackend = 'local' | 'webgpu'

export interface RefinementEstimate {
  seconds: number
  /** Relative half-width of the uncertainty band, e.g. 0.35 for ±35%. */
  band: number
}

const REFERENCE_SECONDS = 13.8
const REFERENCE_SPAN_KM = 120
const SPAN_EXPONENT = 1.36

function deviceFactor(name: string | null | undefined): { factor: number; known: boolean } {
  const label = (name ?? '').toLowerCase()
  if (!label) return { factor: 1, known: false }
  if (/4090|4080|5090|5080/.test(label)) return { factor: 3.2, known: true }
  if (/4070|4060|5070|5060|3090|3080/.test(label)) return { factor: 1.8, known: true }
  if (/3060 laptop|3060 laptop gpu/.test(label)) return { factor: 1, known: true }
  if (/3070|3060|2080|2070/.test(label)) return { factor: 1.15, known: true }
  if (/m3 pro|m3 max|m4 pro|m4 max|m2 pro|m2 max/.test(label)) return { factor: 1.5, known: true }
  if (/apple m1|m2|m3|m4/.test(label)) return { factor: 0.8, known: true }
  if (/intel|uhd|iris|vega|radeon\(tm\) graphics/.test(label)) return { factor: 0.35, known: true }
  return { factor: 1, known: false }
}

export function estimateRefinementSeconds(
  spanKm: number,
  backend: EstimateBackend,
  deviceName?: string | null,
  spanKmY = spanKm,
): RefinementEstimate | null {
  if (backend === 'webgpu') return null
  if (!Number.isFinite(spanKm) || spanKm <= 0 || !Number.isFinite(spanKmY) || spanKmY <= 0) return null
  const { factor, known } = deviceFactor(deviceName)
  // Area-equivalent span keeps the square-calibrated curve meaningful for rectangles.
  const effectiveSpan = Math.sqrt(spanKm * spanKmY)
  const reference = REFERENCE_SECONDS * (effectiveSpan / REFERENCE_SPAN_KM) ** SPAN_EXPONENT
  return { seconds: reference / factor, band: known ? 0.35 : 0.5 }
}

export function estimateBrowserSeconds(
  tiles: { coarse: number; base: number; decoder: number } | undefined,
  deviceName?: string | null,
): RefinementEstimate | null {
  if (!tiles || !/\bxe[-\s]lpg\b/i.test(deviceName ?? '')) return null
  // Edge/WebGPU at 90 m measured ~1.45 s per coarse tile, 0.53–0.62 s
  // per latent tile, and 5.18 s per decode tile with warmed pipelines.
  return { seconds: 1.45 * tiles.coarse + 0.6 * tiles.base + 5.18 * tiles.decoder, band: 0.35 }
}

/** Coarse cells per repository tile, mirroring the server's DEFAULT_TILE_CELLS. */
export const REPO_TILE_CELLS = 4
// Per-pixel inference cost from the two measured reference runs (1.64 Mpx in
// 13.8 s and 7.93 Mpx in 37.3 s). Each repository tile additionally pays a
// subprocess setup (model load, conditioning import), calibrated on a measured
// 73 km / 30 m run: 9 tiles in ~240 s on the reference laptop GPU.
const SECONDS_PER_MEGAPIXEL = 3.74
const TILE_SETUP_SECONDS = 22.8

export interface RepositoryEstimateInput {
  /** Coarse cells on the east-west side of the selection's input grid. */
  cells: number
  /** Coarse cells on the north-south side (defaults to cells for a square). */
  cellsY?: number
  coarseKm: number
  tierM: number
  tileCells?: number
}

/** Repository runs compute whole coarse-grid tiles, so the cost follows the
 *  tile count and tile pixel area, not the selection's input grid size. */
export function repositoryTileCount(cells: number, cellsY = cells, tileCells = REPO_TILE_CELLS): number {
  return Math.ceil(cells / tileCells) * Math.ceil(cellsY / tileCells)
}

export function estimateRepositorySeconds(
  input: RepositoryEstimateInput,
  deviceName?: string | null,
): RefinementEstimate | null {
  const { cells, coarseKm, tierM } = input
  const cellsY = input.cellsY ?? cells
  if (![cells, cellsY, coarseKm, tierM].every(value => Number.isFinite(value) && value > 0)) return null
  const tileCells = input.tileCells ?? REPO_TILE_CELLS
  const tilePx = tileCells * coarseKm * 1000 / tierM
  const megapixels = tilePx * tilePx / 1e6
  const { factor, known } = deviceFactor(deviceName)
  const seconds = repositoryTileCount(cells, cellsY, tileCells) * (TILE_SETUP_SECONDS + SECONDS_PER_MEGAPIXEL * megapixels) / factor
  return { seconds, band: known ? 0.4 : 0.6 }
}

export function formatEstimateDuration(seconds: number, language: string): string {
  if (seconds < 90) {
    return new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(seconds) + ' s'
  }
  const minutes = seconds / 60
  return new Intl.NumberFormat(language, { maximumFractionDigits: minutes < 10 ? 1 : 0 }).format(minutes) + ' min'
}
