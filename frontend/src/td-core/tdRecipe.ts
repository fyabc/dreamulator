/**
 * Typed mirror of `tdRecipe.json`, the single source of TD conditioning constants.
 *
 * Python reads `tdRecipe.json` directly at runtime (no Node needed). The browser
 * and the Node bridge import this mirror because Node's native TypeScript loader
 * requires an import attribute for JSON while Vite uses a plain import — one
 * syntax cannot serve both. A parity test (`tdCore.test.ts` and
 * `tests/test_map/test_td_core_parity.py`) asserts this object deep-equals the
 * JSON, so the two can never drift: edit one and the test fails until you edit
 * the other. This is the principle-2 "pinned + parity" pattern applied to constants.
 */

export interface TdRecipe {
  schema: string
  channels: string[]
  internalScales: Record<string, number>
  lapse: { base: number; precipSlope: number; clipMin: number; clipMax: number; perM: number }
  precipitationCvEpsilonMm: number
  edgePaddingCells: number
  condDefaults: Record<string, number>
  condSnr: number[]
  seed: { default: number; max: number }
  coarseKm: Record<string, number>
  pixelsPerCell: number
  tileCells: number
  redrawHaloPixels: number
  bandEdgesDeg: [number, number]
  overlapDeg: number
  tileStrideCells: number
  boundaryBandKm: number
  seaLevelReference: string
  rounding: string
  browserStage: {
    tileSize: number
    coarseStride: number
    latentStride: number
    decoderSize: number
    decoderStride: number
    latentScale: number
    synthesisPaddingCells: number
    minSpanKm: number
    maxSpanKm: number
  }
}

export const recipe: TdRecipe = {
  schema: 'td-recipe-v1',
  channels: [
    'elevation_m',
    'temperature_sea_level_c',
    'temperature_std_c',
    'precipitation_mm',
    'precipitation_cv_pct',
  ],
  internalScales: { temperature_std_c: 100 },
  lapse: { base: -6.5, precipSlope: 0.0015, clipMin: -9.8, clipMax: -4.0, perM: 0.001 },
  precipitationCvEpsilonMm: 1e-3,
  edgePaddingCells: 64,
  condDefaults: { '0': -1000 },
  condSnr: [0.2, 0.2, 1.0, 0.2, 1.0],
  seed: { default: 42, max: 2147483647 },
  coarseKm: { '90m': 23, '30m': 7.86 },
  pixelsPerCell: 256,
  tileCells: 4,
  redrawHaloPixels: 64,
  bandEdgesDeg: [25, 50],
  overlapDeg: 2.5,
  tileStrideCells: 48,
  boundaryBandKm: 20,
  seaLevelReference: 'truth-cell',
  rounding: 'half-even',
  browserStage: {
    tileSize: 64,
    coarseStride: 48,
    latentStride: 32,
    decoderSize: 512,
    decoderStride: 384,
    latentScale: 8,
    synthesisPaddingCells: 6,
    minSpanKm: 45,
    maxSpanKm: 184,
  },
}
