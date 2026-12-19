/**
 * Tree billboard sprites baked from the Quaternius Stylized Nature MegaKit
 * (CC0, standard/free subset). Kinds 0-4 are CommonTree_1..5 (broadleaf) and
 * 5-9 are Pine_1..5 (conifer), each baked from two camera azimuths to vary the
 * apparent orientation of every tree; kinds 10/11 are three-tree cluster cards.
 * Source models selected for the explorer's forest biomes:
 *   broadleaf (CommonTree): tropical/temperate forests, savanna, grassland;
 *   conifer (Pine): boreal forest, taiga, temperate rainforest, tundra,
 *                   boreal shrubland and alpine.
 */
import common1 from '../../assets/trees/common_1.webp'
import common1b from '../../assets/trees/common_1_b.webp'
import common2 from '../../assets/trees/common_2.webp'
import common2b from '../../assets/trees/common_2_b.webp'
import common3 from '../../assets/trees/common_3.webp'
import common3b from '../../assets/trees/common_3_b.webp'
import common4 from '../../assets/trees/common_4.webp'
import common4b from '../../assets/trees/common_4_b.webp'
import common5 from '../../assets/trees/common_5.webp'
import common5b from '../../assets/trees/common_5_b.webp'
import pine1 from '../../assets/trees/pine_1.webp'
import pine1b from '../../assets/trees/pine_1_b.webp'
import pine2 from '../../assets/trees/pine_2.webp'
import pine2b from '../../assets/trees/pine_2_b.webp'
import pine3 from '../../assets/trees/pine_3.webp'
import pine3b from '../../assets/trees/pine_3_b.webp'
import pine4 from '../../assets/trees/pine_4.webp'
import pine4b from '../../assets/trees/pine_4_b.webp'
import pine5 from '../../assets/trees/pine_5.webp'
import pine5b from '../../assets/trees/pine_5_b.webp'
import clusterBroad from '../../assets/trees/cluster_broad.webp'
import clusterConifer from '../../assets/trees/cluster_conifer.webp'

export const TREE_CLUSTER_BROAD = 10
export const TREE_CLUSTER_CONIFER = 11
export const TREE_MODEL_SPRITES = 10
export const TREE_SPRITE_VARIANTS = 2
export const TREE_CLUSTER_SPRITE_OFFSET = TREE_MODEL_SPRITES * TREE_SPRITE_VARIANTS

/** Sprite array layout: [10 base models][10 alternate-azimuth models][2 clusters]. */
export const TREE_SPRITE_URLS: readonly string[] = [
  common1, common2, common3, common4, common5,
  pine1, pine2, pine3, pine4, pine5,
  common1b, common2b, common3b, common4b, common5b,
  pine1b, pine2b, pine3b, pine4b, pine5b,
  clusterBroad, clusterConifer,
]

export function treeSpriteIndex(kind: number, variant: number): number {
  if (kind >= TREE_CLUSTER_BROAD) {
    return TREE_CLUSTER_SPRITE_OFFSET + (kind === TREE_CLUSTER_CONIFER ? 1 : 0)
  }
  const v = ((variant % TREE_SPRITE_VARIANTS) + TREE_SPRITE_VARIANTS) % TREE_SPRITE_VARIANTS
  return v * TREE_MODEL_SPRITES + Math.max(0, Math.min(TREE_MODEL_SPRITES - 1, kind))
}
