/**
 * Climate-driven biome assignment — exact port of `mc_world_channels.climate_biome_ids`
 * (Köppen-lite, declared empirical thresholds). Climate only reassigns LAND classes;
 * ocean/beach/peaks/snow come from the elevation-heuristic base map so coastlines stay
 * honest. Thresholds are single-sourced from voxelRecipe.json.
 */

import { recipe, BIOME } from './voxelRecipe.ts'

/**
 * Override the elevation-heuristic biome map with climate classes.
 * `t`, `p`, `e` are float64-valued (matching numpy float64 cast order); `slope` and
 * `base` are per-cell arrays of equal length. `land` is fixed from the base map
 * (assignments never produce stony/snowy peaks, so the mask never changes).
 */
export function climateBiomeIds(
  t: ArrayLike<number>,
  p: ArrayLike<number>,
  e: ArrayLike<number>,
  slope: ArrayLike<number>,
  base: ArrayLike<number>,
  seaLevelM = recipe.climateBiome.seaLevelM,
): Uint8Array {
  const c = recipe.climateBiome
  const out = new Uint8Array(base.length)
  for (let i = 0; i < base.length; i++) out[i] = base[i]
  for (let i = 0; i < base.length; i++) {
    const land = e[i] > seaLevelM && out[i] !== BIOME.STONY_PEAKS && out[i] !== BIOME.SNOWY_SLOPES
    if (!land) continue
    const ti = t[i]
    const pi = p[i]
    const si = slope[i]
    if (ti <= c.freezeT) {
      out[i] = BIOME.SNOWY_PLAINS
    } else if (ti <= c.taigaT) {
      out[i] = BIOME.TAIGA
    } else if (pi < c.dryP) {
      out[i] = si > c.badlandsSlope ? BIOME.BADLANDS : BIOME.DESERT
    } else if (pi < c.semiP) {
      out[i] = ti > c.hotT ? BIOME.SAVANNA : BIOME.PLAINS
    } else if (ti > c.hotT && pi >= c.jungleP) {
      out[i] = BIOME.JUNGLE
    } else if (ti > c.taigaT && ti <= c.hotT && pi >= c.semiP) {
      out[i] = pi >= c.forestP ? BIOME.FOREST : BIOME.PLAINS
    }
  }
  return out
}