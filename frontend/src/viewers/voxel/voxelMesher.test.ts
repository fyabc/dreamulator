import { describe, expect, it } from 'vitest'
import { meshChunk } from './voxelMesher.ts'
import { BLK, recipe } from '../../voxel-core/voxelRecipe.ts'
import type { DecodedChunk } from '../../voxel-core/voxelFormat.ts'

const SIDE = recipe.format.chunkSide
const SEA = recipe.seaLevelY

function flatChunk(surf: number, water: number, block: number): DecodedChunk {
  return {
    surfY: new Int16Array(SIDE * SIDE).fill(surf),
    waterTop: new Int16Array(SIDE * SIDE).fill(water),
    surfBlock: new Uint8Array(SIDE * SIDE).fill(block),
    biome4: new Uint8Array(16).fill(3),
    border: new Int16Array(68).fill(surf),
    borderWater: new Int16Array(68).fill(water),
    overlays: [],
    cx: 0, cz: 0, lod: 0, flags: 0,
  }
}

const baseInput = { vScale: 1, hScaleM: 90, seaLevelY: SEA, blocksX: 256, blocksZ: 256 }

function upVertexCount(positions: Float32Array, normals: Float32Array): number {
  let count = 0
  for (let i = 0; i < normals.length; i += 3) {
    if (normals[i] === 0 && normals[i + 1] === 1 && normals[i + 2] === 0) count++
  }
  void positions
  return count
}

describe('voxelMesher', () => {
  it('flat land: one top quad per column, no water, skirt sides at the boundary', () => {
    const mesh = meshChunk({ ...baseInput, chunk: flatChunk(80, SEA, BLK.GRASS), cx: 1, cz: 1, lod: 0 })
    // 256 top quads × 6 vertices.
    expect(upVertexCount(mesh.solid.positions, mesh.solid.normals)).toBe(256 * 6)
    expect(mesh.water.positions.length).toBe(0)
    expect(mesh.plants.positions.length).toBe(0)
    // Boundary sides carry a skirt below the (equal-height) neighbour:
    // 56 edge columns × 1 + 4 corners × 2 = 64 quads.
    const sideVertices = mesh.solid.positions.length / 3 - 256 * 6
    expect(sideVertices).toBe(64 * 6)
    expect(mesh.yMin).toBe(80)
    expect(mesh.yMax).toBe(81)
  })

  it('shallow sea keeps a water column and tints the seafloor', () => {
    const mesh = meshChunk({ ...baseInput, chunk: flatChunk(50, SEA, BLK.SAND), cx: 0, cz: 0, lod: 0 })
    expect(upVertexCount(mesh.water.positions, mesh.water.normals)).toBe(256 * 6)
    // Vertex colours carry tint × shade × depth tint (the texture carries the
    // sand colour): depth (62-50)/40 = 0.3 darkens each channel by its factor.
    const depth = (SEA - 50) / recipe.waterTint.depthBlocks
    recipe.waterTint.rgbFactors.forEach((factor, channel) => {
      expect(mesh.solid.colors[channel]).toBeCloseTo(1 - factor * depth, 5)
    })
  })

  it('vegetation: cubes cull shared faces, plants are two crossed quads', () => {
    const chunk = flatChunk(80, SEA, BLK.GRASS)
    // Two stacked logs (shared face culled) + one grass plant.
    chunk.overlays = [[4, 81, 4, BLK.OAK_LOG], [4, 82, 4, BLK.OAK_LOG], [8, 81, 8, BLK.SHORT_GRASS]]
    const mesh = meshChunk({ ...baseInput, chunk, cx: 0, cz: 0, lod: 0 })
    expect(mesh.plants.positions.length).toBe(2 * 6 * 3)
    // Lower cube: 4 sides (top occupied, bottom on ground); upper: 4 sides + top.
    const topVertices = upVertexCount(mesh.solid.positions, mesh.solid.normals)
    expect(topVertices).toBe(256 * 6 + 6) // terrain tops + the upper cube top
    const totalQuads = mesh.solid.positions.length / 3 / 6
    expect(totalQuads).toBe(256 + 64 + 9)
  })

  it('LOD stride widens columns and skips vegetation beyond LOD1', () => {
    const chunk = flatChunk(80, SEA, BLK.GRASS)
    chunk.overlays = [[4, 81, 4, BLK.OAK_LOG]]
    const lod2 = meshChunk({ ...baseInput, chunk, cx: 0, cz: 0, lod: 2 })
    const xs = lod2.solid.positions.filter((_, i) => i % 3 === 0)
    const width = Math.max(...xs) - Math.min(...xs)
    expect(width).toBeCloseTo(SIDE * 4 * 90, 5)
    const withVeg = meshChunk({ ...baseInput, chunk, cx: 0, cz: 0, lod: 1 })
    expect(withVeg.solid.positions.length).toBeGreaterThan(lod2.solid.positions.length)
  })
})
