/**
 * Ground-cover sprites baked from the Quaternius Stylized Nature MegaKit (CC0,
 * standard/free subset). Models 0-5 are grass cards with varied clump counts
 * and irregular cluster layouts (single, pair, trio and 4-6 clump clusters), 6-7 bushes,
 * 8 a fern, 9-10 flowers, 11-13 rocks. Every model is baked from two camera
 * azimuths (14° / 140°); cards are 256x256 with the content fitting a 236px box
 * and its base on y=250. Grass and fern render as world-anchored crossed quads
 * from the 6x5 atlas (base variants then alternate-azimuth variants); bushes,
 * flowers and rocks stay camera-facing billboards from individual WebP cards.
 */
import atlas from '../../assets/cover/atlas.webp'
import bush from '../../assets/cover/bush.webp'
import bushB from '../../assets/cover/bush_b.webp'
import bushFlower from '../../assets/cover/bush_flower.webp'
import bushFlowerB from '../../assets/cover/bush_flower_b.webp'
import flowerA from '../../assets/cover/flower_a.webp'
import flowerAB from '../../assets/cover/flower_a_b.webp'
import flowerB from '../../assets/cover/flower_b.webp'
import flowerBB from '../../assets/cover/flower_b_b.webp'
import rock1 from '../../assets/cover/rock_1.webp'
import rock1B from '../../assets/cover/rock_1_b.webp'
import rock2 from '../../assets/cover/rock_2.webp'
import rock2B from '../../assets/cover/rock_2_b.webp'
import rock3 from '../../assets/cover/rock_3.webp'
import rock3B from '../../assets/cover/rock_3_b.webp'

export const GROUND_COVER_ATLAS_URL = atlas
export const GROUND_COVER_MODEL_COUNT = 14
export const GROUND_COVER_SPRITE_VARIANTS = 2
export const GROUND_COVER_GRASS_MODELS = 6
export const GROUND_COVER_FERN_MODEL = 8
export const GROUND_COVER_ROCK_START = 11
export const GROUND_COVER_ATLAS_COLS = 6
export const GROUND_COVER_ATLAS_ROWS = 5

/** Content width / height of each atlas cell in sprite-index order
 *  ([14 base variants][14 alternate-azimuth variants]), measured from the
 *  composed alpha bounds; max(contentW, contentH) is 236px for every card. */
export const GROUND_COVER_ASPECTS: readonly number[] = [
  0.5042, 1.6389, 1.9504, 2.5376, 1.888, 2.2476, 1.262, 1.2292, 3.0649, 0.6441, 0.7119,
  1.5032, 1.4568, 1.3721,
  0.5127, 1.5946, 2.2692, 2.5106, 2.3838, 2.5106, 1.2487, 1.2292, 2.7126, 0.7076, 0.6017,
  1.3111, 1.6857, 1.5032,
]

const BILLBOARD_URLS: Readonly<Record<number, readonly [string, string]>> = {
  6: [bush, bushB],
  7: [bushFlower, bushFlowerB],
  9: [flowerA, flowerAB],
  10: [flowerB, flowerBB],
  11: [rock1, rock1B],
  12: [rock2, rock2B],
  13: [rock3, rock3B],
}

export function groundCoverBillboardUrls(model: number): readonly [string, string] | null {
  return BILLBOARD_URLS[model] ?? null
}

export function groundCoverSpriteIndex(model: number, variant: number): number {
  const v = ((variant % GROUND_COVER_SPRITE_VARIANTS) + GROUND_COVER_SPRITE_VARIANTS)
    % GROUND_COVER_SPRITE_VARIANTS
  const m = Math.max(0, Math.min(GROUND_COVER_MODEL_COUNT - 1, model))
  return v * GROUND_COVER_MODEL_COUNT + m
}
