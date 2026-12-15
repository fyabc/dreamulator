/**
 * Chunk-local vegetation — port of `_generate_vegetation_overlays`
 * (minecraft_export.py:642–781) with hash RNG instead of a sequential generator.
 * Candidates come from the global jittered 7×7 grid; every random draw is keyed on
 * (seed, salt, global_x, global_z, draw_index) so any chunk patch produces the same
 * overlays as the whole window. Species shapes, density rules and probabilities are
 * unchanged; only the RNG mechanism differs (author-approved one-time position change).
 */

import { recipe, BLK, BIOME } from './voxelRecipe.ts'
import { hashDraw } from './voxelNoise.ts'

const side = recipe.format.chunkSide

// Distinct salts for each independent draw stream (order-independent).
const SALT = { jitterX: 1001, jitterZ: 1002, prob: 1003, trunk: 1004, birch: 1005, ground: 1006, fern: 1007 }

export interface VegetationInput {
  surfY: Int16Array
  surfBlock: Uint8Array
  slope: Float32Array
  forest: Float32Array
  biome4: Uint8Array
  precipPatch?: ArrayLike<number> | null
  maxY: number
  cx: number
  cz: number
  seed: number
  halo: number
  ps: number
}

/** Overlay blocks clipped to the chunk: list of [lx, y, lz, blk] (global y). */
export function vegetationOverlays(input: VegetationInput): Array<[number, number, number, number]> {
  const { surfY, surfBlock, slope, forest, biome4, precipPatch, maxY, cx, cz, seed, halo, ps } = input
  const v = recipe.vegetation
  const sea = recipe.seaLevelY
  const ox = cx * side - halo
  const oz = cz * side - halo
  const out: Array<[number, number, number, number]> = []
  const put = (gx: number, y: number, gz: number, blk: number): void => {
    const lx = gx - cx * side
    const lz = gz - cz * side
    if (lx >= 0 && lx < side && lz >= 0 && lz < side && y > recipe.minY && y <= maxY) {
      out.push([lx, y, lz, blk])
    }
  }
  const pidx = (gz: number, gx: number): number => (gz - oz) * ps + (gx - ox)
  const inPatch = (gz: number, gx: number): boolean => gx >= ox && gx < ox + ps && gz >= oz && gz < oz + ps
  const biomeAt = (gz: number, gx: number): number => {
    const bx = Math.min(3, Math.max(0, Math.floor((gx - cx * side - 2) / 4)))
    const bz = Math.min(3, Math.max(0, Math.floor((gz - cz * side - 2) / 4)))
    return biome4[bz * 4 + bx]
  }
  const intDraw = (salt: number, gx: number, gz: number, lo: number, hi: number): number =>
    lo + Math.floor(hashDraw(seed, salt, gx, gz, 0) * (hi - lo))

  // Candidate grid: global points 3 + 7k intersecting the patch.
  const startZ = 3 + Math.ceil((oz + v.gridMargin - 3) / v.step) * v.step
  const startX = 3 + Math.ceil((ox + v.gridMargin - 3) / v.step) * v.step
  for (let gz = startZ; gz < oz + ps - v.gridMargin; gz += v.step) {
    for (let gx = startX; gx < ox + ps - v.gridMargin; gx += v.step) {
      const tx = gx + intDraw(SALT.jitterX, gx, gz, v.jitter[0], v.jitter[1] + 1)
      const tz = gz + intDraw(SALT.jitterZ, gx, gz, v.jitter[0], v.jitter[1] + 1)
      if (!inPatch(tz, tx)) continue
      const i = pidx(tz, tx)
      const sb = surfBlock[i]
      if (sb !== BLK.GRASS && sb !== BLK.PODZOL && sb !== BLK.MOSS) continue
      if (slope[i] > v.slopeMax) continue
      const ty = surfY[i]
      if (ty <= sea + v.tyMinOffset || ty >= maxY - v.tyMaxOffset) continue
      const nval = forest[i]
      const baseProb = sb === BLK.PODZOL ? v.baseProbPodzol : v.baseProbOther
      let prob = Math.max(v.probClip[0], Math.min(v.probClip[1], baseProb + v.probNoiseCoef * nval))
      if (precipPatch) prob *= Math.min(Math.max(precipPatch[i] / v.precipDiv, v.precipClip[0]), v.precipClip[1])
      if (hashDraw(seed, SALT.prob, gx, gz, 0) > prob) continue

      const biome = biomeAt(tz, tx)
      if (biome === BIOME.DESERT) {
        const h = intDraw(SALT.trunk, gx, gz, v.trunk.cactus[0], v.trunk.cactus[1])
        for (let dy = 1; dy < h; dy++) put(tx, ty + dy, tz, BLK.CACTUS)
      } else if (biome === BIOME.SAVANNA) {
        const trunkH = intDraw(SALT.trunk, gx, gz, v.trunk.acacia[0], v.trunk.acacia[1])
        for (let dy = 1; dy <= trunkH; dy++) put(tx, ty + dy, tz, BLK.ACACIA_LOG)
        for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) {
          if (Math.abs(dx) + Math.abs(dz) <= 3) put(tx + dx, ty + trunkH + 1, tz + dz, BLK.ACACIA_LEAVES)
        }
      } else if (biome === BIOME.JUNGLE) {
        const trunkH = intDraw(SALT.trunk, gx, gz, v.trunk.jungle[0], v.trunk.jungle[1])
        for (let dy = 1; dy <= trunkH; dy++) put(tx, ty + dy, tz, BLK.JUNGLE_LOG)
        for (const dy of [trunkH - 1, trunkH, trunkH + 1]) {
          const radius = dy < trunkH + 1 ? 2 : 1
          for (let dz = -radius; dz <= radius; dz++) for (let dx = -radius; dx <= radius; dx++) {
            if (Math.abs(dx) + Math.abs(dz) <= radius + 1 && !(dx === 0 && dz === 0)) {
              put(tx + dx, ty + dy, tz + dz, BLK.JUNGLE_LEAVES)
            }
          }
        }
      } else if (sb === BLK.PODZOL) {
        const trunkH = intDraw(SALT.trunk, gx, gz, v.trunk.spruce[0], v.trunk.spruce[1])
        for (let dy = 1; dy <= trunkH; dy++) put(tx, ty + dy, tz, BLK.SPRUCE_LOG)
        put(tx, ty + trunkH + 1, tz, BLK.SPRUCE_LEAVES)
        for (let dy = 2; dy <= trunkH; dy++) {
          const radius = dy <= trunkH - 2 ? 2 : 1
          for (let dz = -radius; dz <= radius; dz++) for (let dx = -radius; dx <= radius; dx++) {
            if (dx === 0 && dz === 0) continue
            if (Math.abs(dx) + Math.abs(dz) <= radius + 1) put(tx + dx, ty + dy, tz + dz, BLK.SPRUCE_LEAVES)
          }
        }
      } else {
        const isBirch = hashDraw(seed, SALT.birch, gx, gz, 0) < v.birchProb
        const logBlk = isBirch ? BLK.BIRCH_LOG : BLK.OAK_LOG
        const leafBlk = isBirch ? BLK.BIRCH_LEAVES : BLK.OAK_LEAVES
        const range = isBirch ? v.trunk.birch : v.trunk.oak
        const trunkH = intDraw(SALT.trunk, gx, gz, range[0], range[1])
        for (let dy = 1; dy <= trunkH; dy++) put(tx, ty + dy, tz, logBlk)
        for (const dy of [trunkH - 1, trunkH]) {
          for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) {
            if (dx === 0 && dz === 0) continue
            if (Math.abs(dx) === 2 && Math.abs(dz) === 2) continue
            put(tx + dx, ty + dy, tz + dz, leafBlk)
          }
        }
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          if (Math.abs(dx) + Math.abs(dz) <= 1 || (dx === 0 && dz === 0)) put(tx + dx, ty + trunkH + 1, tz + dz, leafBlk)
        }
      }
    }
  }

  // Ground cover on the chunk interior cells.
  for (let lz = 0; lz < side; lz++) {
    for (let lx = 0; lx < side; lx++) {
      const gx = cx * side + lx
      const gz = cz * side + lz
      const i = pidx(gz, gx)
      const sb = surfBlock[i]
      const sy = surfY[i]
      if ((sb === BLK.GRASS || sb === BLK.MOSS) && slope[i] < v.groundSlopeMax && sy > sea + v.tyMinOffset) {
        const rv = hashDraw(seed, SALT.ground, gx, gz, 0)
        if (rv < v.groundCoverPick) {
          const blk = rv < v.poppyMax ? BLK.POPPY : rv < v.dandelionMax ? BLK.DANDELION : BLK.SHORT_GRASS
          put(gx, sy + 1, gz, blk)
        }
      }
      if (sb === BLK.PODZOL && slope[i] < v.groundSlopeMax && sy > sea + v.tyMinOffset) {
        if (hashDraw(seed, SALT.fern, gx, gz, 0) < v.fernPick) put(gx, sy + 1, gz, BLK.FERN)
      }
    }
  }
  return out
}