import { recipe } from './tdRecipe.ts'

/** The threefold nested display grid keeps parent edges at both fine levels. */
export const NATIVE_FINE_DIVISOR = 3

/** Choose a nested authority grid from the effective meridional source spacing. */
export function nativeSubdivisionPlan(radiusKm: number, sourceRows: number) {
  if (!Number.isFinite(radiusKm) || radiusKm <= 0 || !Number.isSafeInteger(sourceRows) || sourceRows < 2) {
    throw new RangeError('Invalid native terrain dimensions')
  }
  const meridionalMeters = Math.PI * radiusKm * 1000 / sourceRows
  const middleToStandard = recipe.browserStage.latentScale
  const nominalMiddleMeters = recipe.coarseKm['90m'] * 1000 * middleToStandard / recipe.pixelsPerCell
  const middle = Math.max(1, Math.round(meridionalMeters / nominalMiddleMeters))
  const standard = middle * middleToStandard
  const fine = standard * NATIVE_FINE_DIVISOR
  if (!Number.isSafeInteger(fine * sourceRows)) throw new RangeError('Native terrain grid exceeds integer coordinates')
  return {
    meridional_source_sample_m: meridionalMeters,
    nominal_intermediate_sample_m: nominalMiddleMeters,
    subdivisions_per_native_pixel: { overview: 1, intermediate: middle, '90m': standard, '30m': fine },
  }
}
