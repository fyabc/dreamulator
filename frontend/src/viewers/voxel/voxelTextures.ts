/**
 * Procedural Minecraft-style block texture atlas (renderer-only aesthetic asset).
 *
 * One 256×256 canvas of 16×16 pixel-art tiles, generated deterministically from
 * the shared hash RNG so every session shows the same textures. Faces map into
 * the atlas by (block, face kind): grass carries a dirt side with a green rim,
 * logs bark versus rings, ores speckle over stone. Plants live in alpha-cutout
 * tiles for the cross-quads. Cost is one texture plus a UV attribute — the
 * geometry and draw-call budget are unchanged.
 */

import { hashDraw } from '../../voxel-core/voxelNoise.ts'
import { BLK, recipe } from '../../voxel-core/voxelRecipe.ts'

export const ATLAS_TILES = 16
export const TILE_PX = 16
const ATLAS_PX = ATLAS_TILES * TILE_PX

export type FaceKind = 'top' | 'side' | 'bottom' | 'plant'

/** tile index per (block, face); blocks without variants reuse one tile. */
const tileOf = new Map<string, number>()
let nextTile = 0
function tile(block: number, face: FaceKind): number {
  const key = `${block}:${face}`
  let index = tileOf.get(key)
  if (index === undefined) {
    index = nextTile++
    tileOf.set(key, index)
  }
  return index
}

type RGB = [number, number, number]
type Painter = (x: number, y: number, rnd: (salt: number) => number) => RGB | [number, number, number, number]

function noisePainter(base: RGB, spread: number, _seed: number): Painter {
  return (_x, _y, rnd) => {
    const n = (rnd(1) - 0.5) * 2 * spread
    const patch = (rnd(2) - 0.5) * spread * 0.6
    return [base[0] + n + patch, base[1] + n + patch, base[2] + n + patch]
  }
}

function specklePainter(base: RGB, spread: number, speck: RGB, chance: number, seed: number): Painter {
  const noise = noisePainter(base, spread, seed)
  return (x, y, rnd) => (rnd(3) < chance ? speck : noise(x, y, rnd))
}

const DIRT: RGB = [134, 96, 67]
const STONE: RGB = [126, 126, 128]
const GRASS: RGB = [124, 176, 84]

const painters = new Map<number, Painter>()
function paint(index: number, painter: Painter): void {
  painters.set(index, painter)
}

/** Register every tile's painter once; tile ids are stable per (block, face). */
function registerTiles(): void {
  const simple: Array<[number, RGB, number]> = [
    [BLK.DIRT, DIRT, 14], [BLK.STONE, STONE, 10], [BLK.SAND, [219, 207, 163], 10],
    [BLK.SNOW, [242, 246, 250], 6], [BLK.GRAVEL, [138, 134, 130], 18],
    [BLK.MOSS, [95, 136, 58], 14], [BLK.COARSE_DIRT, [124, 94, 68], 18],
    [BLK.ANDESITE, [142, 142, 146], 8], [BLK.BEDROCK, [50, 50, 50], 26],
    [BLK.DEEPSLATE, [80, 80, 85], 10], [BLK.RED_SAND, [168, 86, 42], 12],
    [BLK.PODZOL, [102, 112, 68], 12], [BLK.WATER, [45, 95, 168], 8],
    [BLK.CACTUS, [62, 122, 62], 10],
  ]
  for (const [block, base, spread] of simple) {
    const index = tile(block, 'top')
    tile(block, 'side')
    tile(block, 'bottom')
    paint(index, noisePainter(base, spread, block))
    painters.set(tile(block, 'side'), noisePainter(base, spread, block + 1))
    painters.set(tile(block, 'bottom'), noisePainter(base, spread, block + 2))
  }
  // Grass: green top, dirt side with a green rim, dirt bottom.
  paint(tile(BLK.GRASS, 'top'), noisePainter(GRASS, 16, BLK.GRASS))
  paint(tile(BLK.GRASS, 'side'), (x, y, rnd) =>
    y < 3 + Math.floor(rnd(4) * 2) ? noisePainter(GRASS, 16, 9)(x, y, rnd) : noisePainter(DIRT, 14, 8)(x, y, rnd))
  paint(tile(BLK.GRASS, 'bottom'), noisePainter(DIRT, 14, BLK.DIRT))
  // Cobblestone: cell borders over stone.
  paint(tile(BLK.COBBLESTONE, 'top'), (x, y, rnd) => {
    const border = (x % 5 === 0 || y % 5 === 0) ? -34 : 0
    const n = (rnd(1) - 0.5) * 20
    return [STONE[0] + n + border, STONE[1] + n + border, STONE[2] + n + border]
  })
  painters.set(tile(BLK.COBBLESTONE, 'side'), painters.get(tile(BLK.COBBLESTONE, 'top'))!)
  painters.set(tile(BLK.COBBLESTONE, 'bottom'), painters.get(tile(BLK.COBBLESTONE, 'top'))!)
  // Logs: vertical bark stripes on sides, rings on top.
  const logs: Array<[number, RGB, RGB]> = [
    [BLK.OAK_LOG, [102, 76, 46], [176, 143, 92]], [BLK.SPRUCE_LOG, [74, 56, 36], [120, 92, 60]],
    [BLK.BIRCH_LOG, [212, 208, 198], [168, 160, 148]], [BLK.JUNGLE_LOG, [86, 62, 38], [140, 108, 70]],
    [BLK.ACACIA_LOG, [108, 82, 52], [168, 86, 42]],
  ]
  for (const [block, bark, ring] of logs) {
    paint(tile(block, 'side'), (x, _y, rnd) => {
      const stripe = x % 4 === 0 ? -22 : 0
      const n = (rnd(1) - 0.5) * 16
      return [bark[0] + n + stripe, bark[1] + n + stripe, bark[2] + n + stripe]
    })
    paint(tile(block, 'top'), (x, y, rnd) => {
      const d = Math.max(Math.abs(x - 7.5), Math.abs(y - 7.5))
      const ringBand = Math.floor(d) % 2 === 0 ? 0 : -26
      const n = (rnd(1) - 0.5) * 12
      return [ring[0] + n + ringBand, ring[1] + n + ringBand, ring[2] + n + ringBand]
    })
    painters.set(tile(block, 'bottom'), painters.get(tile(block, 'top'))!)
  }
  // Leaves: noisy green with darker clumps (opaque, MC fast-graphics style).
  const leaves: Array<[number, RGB]> = [
    [BLK.OAK_LEAVES, [62, 118, 46]], [BLK.SPRUCE_LEAVES, [44, 82, 54]],
    [BLK.BIRCH_LEAVES, [110, 156, 78]], [BLK.JUNGLE_LEAVES, [58, 122, 46]],
    [BLK.ACACIA_LEAVES, [122, 142, 62]],
  ]
  for (const [block, base] of leaves) {
    const painter = specklePainter(base, 18, [base[0] - 30, base[1] - 34, base[2] - 26], 0.22, block)
    paint(tile(block, 'top'), painter)
    painters.set(tile(block, 'side'), painter)
    painters.set(tile(block, 'bottom'), painter)
  }
  // Ores: stone base with coloured nuggets.
  const ores: Array<[number, RGB]> = [
    [BLK.COAL_ORE, [40, 40, 44]], [BLK.IRON_ORE, [216, 176, 140]], [BLK.DIAMOND_ORE, [92, 220, 224]],
  ]
  for (const [block, speck] of ores) {
    const painter = specklePainter(STONE, 10, speck, 0.14, block)
    paint(tile(block, 'top'), painter)
    painters.set(tile(block, 'side'), painter)
    painters.set(tile(block, 'bottom'), painter)
  }
  // Plants: alpha cutouts for the cross-quads.
  const stem: RGB = [70, 120, 50]
  paint(tile(BLK.SHORT_GRASS, 'plant'), (x, y, rnd) => {
    const blade = Math.abs(x - 8) < 1.5 + (15 - y) * 0.35 && y > 3 && rnd(1) > 0.25
    return blade ? [stem[0] + rnd(2) * 30, stem[1] + rnd(2) * 40, stem[2], 255] : [0, 0, 0, 0]
  })
  paint(tile(BLK.FERN, 'plant'), (x, y, rnd) => {
    const frond = y > 4 && (Math.abs(x - 8) < 1 || (y % 3 === 0 && Math.abs(x - 8) < 5)) && rnd(1) > 0.2
    return frond ? [56, 110, 44, 255] : [0, 0, 0, 0]
  })
  const flower = (petal: RGB): Painter => (x, y, rnd) => {
    const head = (x - 8) ** 2 + (y - 5) ** 2 < 6
    const stalk = Math.abs(x - 8) < 1 && y > 6
    if (head) return [petal[0], petal[1], petal[2], 255]
    if (stalk) return [stem[0], stem[1], stem[2], 255]
    void rnd
    return [0, 0, 0, 0]
  }
  paint(tile(BLK.POPPY, 'plant'), flower([210, 58, 52]))
  paint(tile(BLK.DANDELION, 'plant'), flower([235, 208, 60]))
}

registerTiles()

/** Pure UV lookup (worker-safe: no DOM). v is up, three.js texture space. */
export function tileUV(block: number, face: FaceKind): [number, number, number, number] {
  const index = tile(block, face)
  const tx = index % ATLAS_TILES
  const ty = Math.floor(index / ATLAS_TILES)
  const u0 = tx / ATLAS_TILES
  const v0 = 1 - (ty + 1) / ATLAS_TILES
  return [u0, v0, u0 + 1 / ATLAS_TILES, v0 + 1 / ATLAS_TILES]
}

export interface Atlas {
  canvas: HTMLCanvasElement
}

let cached: Atlas | null = null

export function blockAtlas(): Atlas {
  if (cached) return cached
  const canvas = document.createElement('canvas')
  canvas.width = ATLAS_PX
  canvas.height = ATLAS_PX
  const ctx = canvas.getContext('2d')!
  const image = ctx.createImageData(ATLAS_PX, ATLAS_PX)
  for (const [key, index] of tileOf) {
    const block = Number(key.split(':')[0])
    const painter = painters.get(index) ?? noisePainter([255, 0, 255], 0, 0)
    const tx = (index % ATLAS_TILES) * TILE_PX
    const ty = Math.floor(index / ATLAS_TILES) * TILE_PX
    for (let y = 0; y < TILE_PX; y++) {
      for (let x = 0; x < TILE_PX; x++) {
        const rnd = (salt: number): number => hashDraw(block * 31 + salt, salt, x, y, 0)
        const [r, g, b, a] = painter(x, y, rnd)
        const offset = ((ty + y) * ATLAS_PX + tx + x) * 4
        image.data[offset] = Math.max(0, Math.min(255, r))
        image.data[offset + 1] = Math.max(0, Math.min(255, g))
        image.data[offset + 2] = Math.max(0, Math.min(255, b))
        image.data[offset + 3] = a === undefined ? 255 : a
      }
    }
  }
  ctx.putImageData(image, 0, 0)
  cached = { canvas }
  return cached
}

/** MC-style directional face shading multiplied into vertex colours. */
export const FACE_SHADE: Record<'top' | 'bottom' | 'north' | 'south' | 'east' | 'west', number> = {
  top: 1.0, bottom: 0.5, north: 0.8, south: 0.8, east: 0.6, west: 0.6,
}

/** Blocks whose texture is greyscale-tinted by the vertex colour (biome grass). */
export function tintOf(block: number): RGB {
  if (block === BLK.GRASS || block === BLK.SHORT_GRASS || block === BLK.FERN) {
    const grass = recipe.blockColors[BLK.GRASS]
    return [grass[0] / 124, grass[1] / 176, grass[2] / 84]
  }
  return [1, 1, 1]
}

/** Biome grass albedo (MC-style), keyed by short biome name. Savanna is the
 *  yellow-green dry grass, taiga the grey-green conifer floor, jungle lush. */
export const BIOME_GRASS: Record<string, RGB> = {
  plains: [109, 158, 72], forest: [98, 150, 70], taiga: [96, 128, 80],
  stony_peaks: [128, 138, 120], snowy_slopes: [128, 148, 128], snowy_plains: [128, 148, 128],
  savanna: [191, 183, 85], jungle: [89, 142, 40], badlands: [148, 128, 80],
}

/** Grass tint multiplier for a chunk biome4 index (recipe.biomes order). */
export function grassTintOf(biomeIndex: number): RGB {
  const name = (recipe.biomes[biomeIndex] ?? '').replace('minecraft:', '')
  const g = BIOME_GRASS[name] ?? BIOME_GRASS.plains
  return [g[0] / 124, g[1] / 176, g[2] / 84]
}
