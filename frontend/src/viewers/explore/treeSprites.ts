/**
 * Tree billboard sprites baked from the Quaternius Stylized Nature MegaKit
 * (CC0, standard/free subset). Kinds 0-4 are CommonTree_1..5 (broadleaf),
 * 5-9 are Pine_1..5 (conifer), and 10/11 are three-tree cluster cards.
 * Source models selected for the explorer's forest biomes:
 *   broadleaf (CommonTree): tropical/temperate forests, savanna, grassland;
 *   conifer (Pine): boreal forest, taiga, temperate rainforest, tundra,
 *                   boreal shrubland and alpine.
 */
import common1 from '../../assets/trees/common_1.webp'
import common2 from '../../assets/trees/common_2.webp'
import common3 from '../../assets/trees/common_3.webp'
import common4 from '../../assets/trees/common_4.webp'
import common5 from '../../assets/trees/common_5.webp'
import pine1 from '../../assets/trees/pine_1.webp'
import pine2 from '../../assets/trees/pine_2.webp'
import pine3 from '../../assets/trees/pine_3.webp'
import pine4 from '../../assets/trees/pine_4.webp'
import pine5 from '../../assets/trees/pine_5.webp'
import clusterBroad from '../../assets/trees/cluster_broad.webp'
import clusterConifer from '../../assets/trees/cluster_conifer.webp'

export const TREE_CLUSTER_BROAD = 10
export const TREE_CLUSTER_CONIFER = 11

export const TREE_SPRITE_URLS: readonly string[] = [
  common1, common2, common3, common4, common5,
  pine1, pine2, pine3, pine4, pine5,
  clusterBroad, clusterConifer,
]
