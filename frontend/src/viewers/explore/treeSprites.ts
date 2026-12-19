/**
 * Tree billboard sprites baked from the Quaternius Stylized Nature MegaKit
 * (CC0, standard/free subset). Kinds 0-4 are CommonTree_1..5 (broadleaf) and
 * 5-9 are Pine_1..5 (conifer), each baked from two camera azimuths to vary the
 * apparent orientation of every tree; every model also has a material-baked
 * snow version (snow mixed onto upward-facing surfaces in Blender). Kinds
 * 10/11 are three-tree cluster cards, with matching snow cluster cards.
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
import common1Snow from '../../assets/trees/common_1_snow.webp'
import common1SnowB from '../../assets/trees/common_1_snow_b.webp'
import common2Snow from '../../assets/trees/common_2_snow.webp'
import common2SnowB from '../../assets/trees/common_2_snow_b.webp'
import common3Snow from '../../assets/trees/common_3_snow.webp'
import common3SnowB from '../../assets/trees/common_3_snow_b.webp'
import common4Snow from '../../assets/trees/common_4_snow.webp'
import common4SnowB from '../../assets/trees/common_4_snow_b.webp'
import common5Snow from '../../assets/trees/common_5_snow.webp'
import common5SnowB from '../../assets/trees/common_5_snow_b.webp'
import pine1Snow from '../../assets/trees/pine_1_snow.webp'
import pine1SnowB from '../../assets/trees/pine_1_snow_b.webp'
import pine2Snow from '../../assets/trees/pine_2_snow.webp'
import pine2SnowB from '../../assets/trees/pine_2_snow_b.webp'
import pine3Snow from '../../assets/trees/pine_3_snow.webp'
import pine3SnowB from '../../assets/trees/pine_3_snow_b.webp'
import pine4Snow from '../../assets/trees/pine_4_snow.webp'
import pine4SnowB from '../../assets/trees/pine_4_snow_b.webp'
import pine5Snow from '../../assets/trees/pine_5_snow.webp'
import pine5SnowB from '../../assets/trees/pine_5_snow_b.webp'
import clusterBroadSnow from '../../assets/trees/cluster_broad_snow.webp'
import clusterConiferSnow from '../../assets/trees/cluster_conifer_snow.webp'

export const TREE_CLUSTER_BROAD = 10
export const TREE_CLUSTER_CONIFER = 11
export const TREE_MODEL_SPRITES = 10
export const TREE_SPRITE_VARIANTS = 2
export const TREE_SNOW_SPRITE_OFFSET = TREE_MODEL_SPRITES * TREE_SPRITE_VARIANTS
export const TREE_CLUSTER_SPRITE_OFFSET = TREE_SNOW_SPRITE_OFFSET * 2
export const TREE_SNOW_CLUSTER_SPRITE_OFFSET = TREE_CLUSTER_SPRITE_OFFSET + 2

/** Sprite array layout: [10 green models][10 green alternate-azimuth models]
 *  [10 snow models][10 snow alternate-azimuth models]
 *  [broad/conifer clusters][snow broad/conifer clusters]. */
export const TREE_SPRITE_URLS: readonly string[] = [
  common1, common2, common3, common4, common5,
  pine1, pine2, pine3, pine4, pine5,
  common1b, common2b, common3b, common4b, common5b,
  pine1b, pine2b, pine3b, pine4b, pine5b,
  common1Snow, common2Snow, common3Snow, common4Snow, common5Snow,
  pine1Snow, pine2Snow, pine3Snow, pine4Snow, pine5Snow,
  common1SnowB, common2SnowB, common3SnowB, common4SnowB, common5SnowB,
  pine1SnowB, pine2SnowB, pine3SnowB, pine4SnowB, pine5SnowB,
  clusterBroad, clusterConifer,
  clusterBroadSnow, clusterConiferSnow,
]

export function treeSpriteIndex(kind: number, variant: number, snowy = false): number {
  if (kind >= TREE_CLUSTER_BROAD) {
    const base = snowy ? TREE_SNOW_CLUSTER_SPRITE_OFFSET : TREE_CLUSTER_SPRITE_OFFSET
    return base + (kind === TREE_CLUSTER_CONIFER ? 1 : 0)
  }
  const v = ((variant % TREE_SPRITE_VARIANTS) + TREE_SPRITE_VARIANTS) % TREE_SPRITE_VARIANTS
  const model = Math.max(0, Math.min(TREE_MODEL_SPRITES - 1, kind))
  return (snowy ? TREE_SNOW_SPRITE_OFFSET : 0) + v * TREE_MODEL_SPRITES + model
}
