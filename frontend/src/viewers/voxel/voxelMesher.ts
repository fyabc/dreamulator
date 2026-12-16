/**
 * Culled-face chunk mesher — pure math, no three.js imports (runs in the worker).
 *
 * One 16×16 chunk becomes three textured vertex-coloured meshes: solid terrain
 * (top faces plus side faces down to the neighbour surface, using the 1-ring
 * border so no neighbour fetch is needed), transparent water tops, and
 * alpha-cutout plant cross-quads. Faces carry Minecraft-style directional
 * shading and atlas UVs (grass rim sides, log bark/rings, ore speckle); vertex
 * colours carry only tint × shade, the texture carries the pixel detail.
 * Vegetation overlays are unit cubes with internal faces culled. At LOD k each
 * sampled column is drawn 2^k columns wide; chunk-boundary sides extend a skirt
 * below the neighbour to hide T-junction cracks against coarser LOD neighbours.
 * Coordinates are window-local metres: x east, y up (sea level at 0), z south.
 */

import { recipe, BLK } from '../../voxel-core/voxelRecipe.ts'
import type { DecodedChunk } from '../../voxel-core/voxelFormat.ts'
import { FACE_SHADE, tileUV, tintOf, grassTintOf, type FaceKind } from './voxelTextures.ts'

export interface MeshBuffers {
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  uvs: Float32Array
}

export interface ChunkMesh {
  solid: MeshBuffers
  water: MeshBuffers
  plants: MeshBuffers
  /** Quantised surface fields kept for the walk-mode ground clamp. */
  surfY: Int16Array
  waterTop: Int16Array
  /** Block-unit vertical extent for the chunk AABB. */
  yMin: number
  yMax: number
}

export interface MesherInput {
  chunk: DecodedChunk
  cx: number
  cz: number
  lod: number
  vScale: number
  /** Metres per window column (native pixel pitch). */
  hScaleM: number
  seaLevelY: number
  blocksX: number
  blocksZ: number
}

const SIDE = recipe.format.chunkSide
const PLANT_BLOCKS = new Set<number>([BLK.SHORT_GRASS, BLK.POPPY, BLK.DANDELION, BLK.FERN])
/** Vegetation is sub-pixel noise beyond LOD1; skip it there (declared degrade). */
const VEGETATION_MAX_LOD = 1

type Vec3 = readonly number[]
type UVRect = readonly [number, number, number, number]

class Builder {
  positions: number[] = []
  normals: number[] = []
  colors: number[] = []
  uvs: number[] = []

  quad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, normal: Vec3, color: Vec3, uv: UVRect): void {
    const [u0, v0, u1, v1] = uv
    const corners: Array<[Vec3, number, number]> = [
      [a, u0, v0], [b, u0, v1], [c, u1, v1], [a, u0, v0], [c, u1, v1], [d, u1, v0],
    ]
    for (const [p, u, v] of corners) {
      this.positions.push(p[0], p[1], p[2])
      this.normals.push(normal[0], normal[1], normal[2])
      this.colors.push(color[0], color[1], color[2])
      this.uvs.push(u, v)
    }
  }

  buffers(): MeshBuffers {
    return {
      positions: new Float32Array(this.positions),
      normals: new Float32Array(this.normals),
      colors: new Float32Array(this.colors),
      uvs: new Float32Array(this.uvs),
    }
  }
}

const UP = [0, 1, 0] as const
const DOWN = [0, -1, 0] as const
const NORTH = [0, 0, -1] as const
const SOUTH = [0, 0, 1] as const
const EAST = [1, 0, 0] as const
const WEST = [-1, 0, 0] as const

function shaded(tint: Vec3, shade: number): [number, number, number] {
  return [tint[0] * shade, tint[1] * shade, tint[2] * shade]
}

/** Border ring index of an out-of-chunk neighbour (4×16 edges + 4 corners). */
function borderIndex(lx: number, lz: number): number | null {
  if (lz === -1 && lx >= 0 && lx < SIDE) return lx
  if (lz === SIDE && lx >= 0 && lx < SIDE) return SIDE + lx
  if (lx === -1 && lz >= 0 && lz < SIDE) return 2 * SIDE + lz
  if (lx === SIDE && lz >= 0 && lz < SIDE) return 3 * SIDE + lz
  if (lx === -1 && lz === -1) return 4 * SIDE
  if (lx === SIDE && lz === -1) return 4 * SIDE + 1
  if (lx === -1 && lz === SIDE) return 4 * SIDE + 2
  if (lx === SIDE && lz === SIDE) return 4 * SIDE + 3
  return null
}

export function meshChunk(input: MesherInput): ChunkMesh {
  const { chunk, cx, cz, lod, vScale, hScaleM, seaLevelY, blocksX, blocksZ } = input
  const stride = 2 ** lod
  const solid = new Builder()
  const water = new Builder()
  const plants = new Builder()
  const surfY = chunk.surfY
  const waterTop = chunk.waterTop
  const cellW = stride * hScaleM
  const originX = (cx * SIDE * stride - blocksX / 2) * hScaleM
  const originZ = (cz * SIDE * stride - blocksZ / 2) * hScaleM
  const yOf = (blockY: number): number => (blockY - seaLevelY) * vScale

  const surfAt = (lx: number, lz: number): number => {
    if (lx >= 0 && lx < SIDE && lz >= 0 && lz < SIDE) return surfY[lz * SIDE + lx]
    const bi = borderIndex(lx, lz)
    return bi === null ? recipe.minY : chunk.border[bi]
  }
  const waterAt = (lx: number, lz: number): number => {
    if (lx >= 0 && lx < SIDE && lz >= 0 && lz < SIDE) return waterTop[lz * SIDE + lx]
    const bi = borderIndex(lx, lz)
    return bi === null ? seaLevelY : chunk.borderWater[bi]
  }

  let yMin = Infinity
  let yMax = -Infinity
  const tint = recipe.waterTint
  for (let lz = 0; lz < SIDE; lz++) {
    for (let lx = 0; lx < SIDE; lx++) {
      const i = lz * SIDE + lx
      const sy = surfY[i]
      const wt = waterTop[i]
      const x0 = originX + lx * cellW
      const x1 = x0 + cellW
      const z0 = originZ + lz * cellW
      const z1 = z0 + cellW
      const top = yOf(sy + 1)
      yMin = Math.min(yMin, sy)
      yMax = Math.max(yMax, Math.max(sy, wt) + 1)
      const block = chunk.surfBlock[i]
      // Grass carries the biome albedo (savanna yellow-green, taiga grey-green),
      // so refined ground matches the biome-coloured surrounding skirt.
      const blockTint = (block === BLK.GRASS || block === BLK.SHORT_GRASS || block === BLK.FERN)
        ? grassTintOf(chunk.biome4[(lz >> 2) * 4 + (lx >> 2)])
        : tintOf(block)
      const submerged = wt > sy
      let topColor = shaded(blockTint, FACE_SHADE.top)
      if (submerged) {
        // Underwater tops darken with depth, as the export preview does.
        const depth = Math.min(1, Math.max(0, (wt - sy) / tint.depthBlocks))
        topColor = [
          topColor[0] * (1 - tint.rgbFactors[0] * depth),
          topColor[1] * (1 - tint.rgbFactors[1] * depth),
          topColor[2] * (1 - tint.rgbFactors[2] * depth),
        ]
      }
      solid.quad([x0, top, z0], [x0, top, z1], [x1, top, z1], [x1, top, z0], UP, topColor, tileUV(block, 'top'))

      // Side faces down to the neighbour surface; chunk-boundary sides carry a
      // skirt so a coarser LOD neighbour cannot show a crack through the seam.
      const skirt = 4 * stride
      const sideUV = tileUV(block, 'side')
      const drawSide = (
        dlx: number, dlz: number, normal: Vec3, shade: number,
        ax0: number, az0: number, ax1: number, az1: number,
      ): void => {
        const ns = surfAt(lx + dlx, lz + dlz)
        const boundary = lx + dlx < 0 || lx + dlx >= SIDE || lz + dlz < 0 || lz + dlz >= SIDE
        let bottom = yOf(ns + 1)
        if (boundary) bottom -= skirt * vScale
        if (bottom >= top) return
        const color = shaded(blockTint, shade)
        if (normal === NORTH) solid.quad([ax1, bottom, az0], [ax0, bottom, az0], [ax0, top, az0], [ax1, top, az0], normal, color, sideUV)
        else if (normal === SOUTH) solid.quad([ax0, bottom, az1], [ax1, bottom, az1], [ax1, top, az1], [ax0, top, az1], normal, color, sideUV)
        else if (normal === EAST) solid.quad([ax1, bottom, az1], [ax1, bottom, az0], [ax1, top, az0], [ax1, top, az1], normal, color, sideUV)
        else solid.quad([ax0, bottom, az0], [ax0, bottom, az1], [ax0, top, az1], [ax0, top, az0], normal, color, sideUV)
      }
      drawSide(0, -1, NORTH, FACE_SHADE.north, x0, z0, x1, z0)
      drawSide(0, 1, SOUTH, FACE_SHADE.south, x0, z1, x1, z1)
      drawSide(1, 0, EAST, FACE_SHADE.east, x1, z0, x1, z1)
      drawSide(-1, 0, WEST, FACE_SHADE.west, x0, z0, x0, z1)

      if (submerged) {
        const wTop = yOf(wt + 1)
        const wColor = shaded([1, 1, 1], FACE_SHADE.top)
        const wUV = tileUV(BLK.WATER, 'top')
        water.quad([x0, wTop, z0], [x0, wTop, z1], [x1, wTop, z1], [x1, wTop, z0], UP, wColor, wUV)
        // Water sides only at the chunk boundary where the neighbour's effective
        // surface (ground or water) is below this column's water top.
        const drawWaterSide = (
          dlx: number, dlz: number, normal: Vec3, shade: number,
          ax0: number, az0: number, ax1: number, az1: number,
        ): void => {
          const nlx = lx + dlx
          const nlz = lz + dlz
          if (nlx >= 0 && nlx < SIDE && nlz >= 0 && nlz < SIDE) return
          const eff = Math.max(surfAt(nlx, nlz), waterAt(nlx, nlz))
          if (eff >= wt) return
          const bottom = yOf(eff + 1 - stride)
          if (bottom >= wTop) return
          const color = shaded([1, 1, 1], shade)
          const uv = tileUV(BLK.WATER, 'side')
          if (normal === NORTH) water.quad([ax1, bottom, az0], [ax0, bottom, az0], [ax0, wTop, az0], [ax1, wTop, az0], normal, color, uv)
          else if (normal === SOUTH) water.quad([ax0, bottom, az1], [ax1, bottom, az1], [ax1, wTop, az1], [ax0, wTop, az1], normal, color, uv)
          else if (normal === EAST) water.quad([ax1, bottom, az1], [ax1, bottom, az0], [ax1, wTop, az0], [ax1, wTop, az1], normal, color, uv)
          else water.quad([ax0, bottom, az0], [ax0, bottom, az1], [ax0, wTop, az1], [ax0, wTop, az0], normal, color, uv)
        }
        drawWaterSide(0, -1, NORTH, FACE_SHADE.north, x0, z0, x1, z0)
        drawWaterSide(0, 1, SOUTH, FACE_SHADE.south, x0, z1, x1, z1)
        drawWaterSide(1, 0, EAST, FACE_SHADE.east, x1, z0, x1, z1)
        drawWaterSide(-1, 0, WEST, FACE_SHADE.west, x0, z0, x0, z1)
      }
    }
  }

  // Vegetation: unit cubes (logs/leaves/cactus) with internal faces culled,
  // plants as two crossed alpha-cutout quads.
  if (lod <= VEGETATION_MAX_LOD) {
    const cubes = chunk.overlays.filter(([, , , blk]) => !PLANT_BLOCKS.has(blk))
    const occupied = new Set<number>()
    const cellKey = (lx: number, y: number, lz: number): number =>
      ((y - recipe.minY) * SIDE + lz) * SIDE + lx
    for (const [lx, y, lz] of cubes) occupied.add(cellKey(lx, y, lz))
    for (const [lx, y, lz, blk] of cubes) {
      const x0 = originX + lx * cellW
      const x1 = x0 + cellW
      const z0 = originZ + lz * cellW
      const z1 = z0 + cellW
      const y0 = yOf(y)
      const y1 = yOf(y + 1)
      const cubeTint = (blk === BLK.GRASS || blk === BLK.SHORT_GRASS || blk === BLK.FERN)
        ? grassTintOf(chunk.biome4[(lz >> 2) * 4 + (lx >> 2)])
        : tintOf(blk)
      yMax = Math.max(yMax, y + 1)
      const free = (dlx: number, dy: number, dlz: number): boolean =>
        !occupied.has(cellKey(lx + dlx, y + dy, lz + dlz))
      if (free(0, 1, 0)) solid.quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], UP, shaded(cubeTint, FACE_SHADE.top), tileUV(blk, 'top'))
      // A cube resting on the ground needs no bottom face.
      const onGround = y === surfAt(lx, lz) + 1
      if (!onGround && free(0, -1, 0)) solid.quad([x0, y0, z1], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], DOWN, shaded(cubeTint, FACE_SHADE.bottom), tileUV(blk, 'bottom'))
      if (free(0, 0, -1)) solid.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], NORTH, shaded(cubeTint, FACE_SHADE.north), tileUV(blk, 'side'))
      if (free(0, 0, 1)) solid.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], SOUTH, shaded(cubeTint, FACE_SHADE.south), tileUV(blk, 'side'))
      if (free(1, 0, 0)) solid.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], EAST, shaded(cubeTint, FACE_SHADE.east), tileUV(blk, 'side'))
      if (free(-1, 0, 0)) solid.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], WEST, shaded(cubeTint, FACE_SHADE.west), tileUV(blk, 'side'))
    }
    for (const [lx, y, lz, blk] of chunk.overlays) {
      if (!PLANT_BLOCKS.has(blk)) continue
      const x0 = originX + lx * cellW
      const x1 = x0 + cellW
      const z0 = originZ + lz * cellW
      const z1 = z0 + cellW
      const y0 = yOf(y)
      const y1 = yOf(y + 1)
      const color = (blk === BLK.GRASS || blk === BLK.SHORT_GRASS || blk === BLK.FERN)
        ? grassTintOf(chunk.biome4[(lz >> 2) * 4 + (lx >> 2)])
        : tintOf(blk)
      const uv = tileUV(blk, 'plant')
      plants.quad([x0, y0, z0], [x1, y0, z1], [x1, y1, z1], [x0, y1, z0], NORTH, color, uv)
      plants.quad([x1, y0, z0], [x0, y0, z1], [x0, y1, z1], [x1, y1, z0], NORTH, color, uv)
    }
  }

  return {
    solid: solid.buffers(),
    water: water.buffers(),
    plants: plants.buffers(),
    surfY: new Int16Array(surfY),
    waterTop: new Int16Array(waterTop),
    yMin: Number.isFinite(yMin) ? yMin : seaLevelY,
    yMax: Number.isFinite(yMax) ? yMax : seaLevelY + 1,
  }
}

export type { FaceKind }
