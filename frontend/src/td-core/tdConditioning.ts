/**
 * Single-source TD conditioning recipe: the lapse rate, sea-level temperature
 * reference and precipitation variability guard, plus a machine-readable
 * descriptor Python applies without hand-copying constants.
 *
 * Canonical decisions (resolve the former three-way drift):
 *  - sea-level temperature references the truth elevation at the conditioning cell
 *    centre (`seaLevelReference: "truth-cell"`), the repository's convention;
 *  - precipitation CV epsilon is 1e-3 mm (the repository's guard), applied to both
 *    `refinement_grid._load_climate_cells` and `region_inputs.conditioning_fields`.
 * The canvas chain keeps its mesh-block-mean reference, declared as a per-chain
 * divergence in the descriptor (out of scope this round).
 */

import { recipe, type TdRecipe } from './tdRecipe.ts'

/** Temperature lapse rate in °C per metre, from annual precipitation (mm). */
export function lapseRate(annualPrecipMm: number): number {
  const { base, precipSlope, clipMin, clipMax, perM } = recipe.lapse
  return Math.max(clipMin, Math.min(clipMax, base + precipSlope * annualPrecipMm)) * perM
}

/**
 * Sea-level temperature: surface mean minus lapse × reference elevation. The
 * reference is the truth elevation at the conditioning cell centre (canonical).
 */
export function seaLevelTemperature(
  tMeanC: number,
  annualPrecipMm: number,
  referenceElevM: number,
): number {
  return tMeanC - lapseRate(annualPrecipMm) * Math.max(0, referenceElevM)
}

/** Precipitation coefficient of variation (%), guarded against a near-zero mean. */
export function precipitationCv(meanMm: number, stdMm: number): number {
  return (stdMm / Math.max(meanMm, recipe.precipitationCvEpsilonMm)) * 100
}

export interface RecipeDescriptor {
  schema: string
  tier: string
  coarseKm: number
  channels: string[]
  internalScales: Record<string, number>
  lapse: TdRecipe['lapse']
  precipitationCvEpsilonMm: number
  edgePaddingCells: number
  condDefaults: Record<string, number>
  condSnr: number[]
  seed: TdRecipe['seed']
  seaLevelReference: string
  /** Per-chain reference-height policy; canvas diverges (mesh block mean). */
  referencePolicy: { repository: string; browser: string; canvas: string }
}

/** Machine-readable assembly recipe for a tier, sourced entirely from tdRecipe. */
export function conditioningRecipe(tier: string): RecipeDescriptor {
  const coarseKm = recipe.coarseKm[tier]
  if (coarseKm === undefined) throw new Error(`Unknown TD tier: ${tier}`)
  return {
    schema: recipe.schema,
    tier,
    coarseKm,
    channels: recipe.channels,
    internalScales: recipe.internalScales,
    lapse: recipe.lapse,
    precipitationCvEpsilonMm: recipe.precipitationCvEpsilonMm,
    edgePaddingCells: recipe.edgePaddingCells,
    condDefaults: recipe.condDefaults,
    condSnr: recipe.condSnr,
    seed: recipe.seed,
    seaLevelReference: recipe.seaLevelReference,
    referencePolicy: { repository: 'truth-cell', browser: 'truth-cell', canvas: 'mesh-block-mean' },
  }
}