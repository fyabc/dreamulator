/**
 * Per-column block stack — the pure fill rule extracted from
 * `_encode_chunk_nbt` (minecraft_export.py:397–442). Used for parity checksums,
 * walk collision and MC NBT cross-checks. Single source for both ends.
 */

import { recipe, BLK } from './voxelRecipe.ts'
import type { ChunkFields } from './voxelFields.ts'

const side = recipe.format.chunkSide

/** Ore hash value for a global block coordinate (bit-exact with numpy uint32). */
export function oreHash(gx: number, y: number, gz: number, seed: number): number {
  const o = recipe.oreHash
  const seedMix = Math.imul(seed, o.seedMult) >>> 0
  const h = (Math.imul(gx, o.gxMult) ^ Math.imul(y, o.ysMult) ^ Math.imul(gz, o.gzMult) ^ seedMix) & o.mask
  return h >>> 0
}

/**
 * Block stack for one column, indexed by (y - minY). `gx`/`gz` are global block
 * coordinates (for the ore hash). `overlays` maps local y → block id (vegetation),
 * applied only into air cells.
 */
export function columnStack(
  fields: ChunkFields,
  lx: number,
  lz: number,
  gx: number,
  gz: number,
  seed: number,
  maxY: number,
  overlays?: Map<number, number>,
): Uint8Array {
  const minY = recipe.minY
  const subDepth = recipe.column.subDepth
  const o = recipe.oreHash
  const li = lz * side + lx
  const sy = fields.surfY[li]
  const sb = fields.surfBlock[li]
  const wt = fields.waterTop[li]
  const isSoil = sb === BLK.GRASS || sb === BLK.SAND || sb === BLK.PODZOL || sb === BLK.MOSS || sb === BLK.COARSE_DIRT
  const subBlock = isSoil ? BLK.DIRT : BLK.STONE
  const out = new Uint8Array(maxY - minY + 1)
  for (let y = minY; y <= maxY; y++) {
    let blk: number = BLK.AIR
    if (y > sy && y <= wt) blk = BLK.WATER
    if (y === sy) blk = sb
    if (y < sy && y >= sy - subDepth) blk = subBlock
    if (y < sy - subDepth && y >= 0) {
      blk = BLK.STONE
      const h = oreHash(gx, y, gz, seed)
      if (h < o.coalMax) blk = BLK.COAL_ORE
      else if (y < o.ironYMax && h >= o.ironMin && h < o.ironMax) blk = BLK.IRON_ORE
    }
    if (y < sy - subDepth && y < 0) {
      blk = BLK.DEEPSLATE
      const h = oreHash(gx, y, gz, seed)
      if (y < o.diamondYMax && h < o.diamondMax) blk = BLK.DIAMOND_ORE
    }
    if (y <= minY + recipe.column.bedrockOffset) blk = BLK.BEDROCK
    out[y - minY] = blk
  }
  if (overlays) {
    for (const [y, blk] of overlays) {
      if (y >= minY && y <= maxY && out[y - minY] === BLK.AIR) out[y - minY] = blk
    }
  }
  return out
}

/** Land/sea mask for acceptance: 1 where the surface is below sea level. */
export function landSeaMask(fields: ChunkFields): Uint8Array {
  const sea = recipe.seaLevelY
  const out = new Uint8Array(side * side)
  for (let i = 0; i < side * side; i++) out[i] = fields.surfY[i] < sea ? 1 : 0
  return out
}