import { describe, expect, it } from 'vitest'
import { desiredChunks, VoxelStream, type ResidentChunk } from './voxelStream.ts'
import { chunkKey, type VoxelManifest } from './voxelTypes.ts'
import { rect } from '../../td-core/tdWindow.ts'
import type { ChunkMesh } from './voxelMesher.ts'

function manifestOf(blocks: number): VoxelManifest {
  const grids: Array<[number, number]> = [0, 1, 2, 3].map((lod) => {
    const n = Math.max(1, blocks / (16 * 2 ** lod))
    return [n, n]
  })
  return {
    schema: 'voxel-manifest-v1', fingerprint: 'fp', vScale: 1, maxY: 319, seaLevelY: 62, minY: -64,
    effSnowline: 180, coniferY: 120, baseLandY: 70, climateSnowline: null, beachBand: 3,
    blocksX: blocks, blocksZ: blocks, chunksX: blocks / 16, chunksZ: blocks / 16,
    lodLevels: 4, lodGrids: grids, hScaleM: 90, climateDriven: false, hydrology: false,
    trees: false, tall: false, seed: 42,
    window: { lat: 0, lon: 0, spanKm: blocks * 0.09, spanKmY: blocks * 0.09, tier: '90m' },
  }
}

const emptyBuffers = () => ({
  positions: new Float32Array(), normals: new Float32Array(), colors: new Float32Array(), uvs: new Float32Array(),
})
const emptyMesh: ChunkMesh = {
  solid: emptyBuffers(),
  water: emptyBuffers(),
  plants: emptyBuffers(),
  surfY: new Int16Array(256).fill(80),
  waterTop: new Int16Array(256).fill(62),
  yMin: 80, yMax: 81,
}

describe('desiredChunks', () => {
  it('coarsest LOD always covers the whole window; finer LODs stay near the camera', () => {
    const manifest = manifestOf(1024)
    const center = 512
    const desired = desiredChunks(manifest, center, center, rect(center - 128, center - 128, 256, 256))
    const byLod = [0, 1, 2, 3].map((lod) => desired.filter((chunk) => chunk.lod === lod))
    // LOD3 grid is 8×8 = 64 chunks, all present as the background.
    expect(byLod[3]).toHaveLength(64)
    // LOD0 covers the footprint (256 columns = 16 chunks square) within its band.
    expect(byLod[0].length).toBeGreaterThan(0)
    for (const chunk of byLod[0]) {
      const dist = Math.hypot(chunk.cx * 16 + 8 - center, chunk.cz * 16 + 8 - center)
      expect(dist).toBeLessThanOrEqual(8 * 16)
    }
    // No area is assigned twice: keys are unique.
    expect(new Set(desired.map((chunk) => chunk.key)).size).toBe(desired.length)
  })

  it('a footprint at the window corner clips to the grid', () => {
    const manifest = manifestOf(256)
    const desired = desiredChunks(manifest, 0, 0, rect(-64, -64, 128, 128))
    for (const chunk of desired) {
      const [gz, gx] = manifest.lodGrids[chunk.lod]
      expect(chunk.cx).toBeGreaterThanOrEqual(0)
      expect(chunk.cx).toBeLessThan(gx)
      expect(chunk.cz).toBeGreaterThanOrEqual(0)
      expect(chunk.cz).toBeLessThan(gz)
    }
  })
})

describe('VoxelStream', () => {
  it('fetches with bounded concurrency, caches residents and samples the ground', async () => {
    const manifest = manifestOf(256)
    let inFlight = 0
    let maxInFlight = 0
    const added: string[] = []
    const removed: string[] = []
    const stream = new VoxelStream(manifest, {
      fetchChunk: async () => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight--
        return new ArrayBuffer(0)
      },
      mesh: async () => emptyMesh,
      onAdd: (key) => added.push(key),
      onRemove: (key) => removed.push(key),
      onVisibility: () => {},
      onStale: () => {},
    })
    const footprint = rect(0, 0, 256, 256)
    const want = desiredChunks(manifest, 128, 128, footprint).length
    stream.update(128, 128, footprint)
    // Let the queue drain fully before asserting stability.
    for (let i = 0; i < 200 && added.length < want; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(maxInFlight).toBeLessThanOrEqual(6)
    expect(added.length).toBe(want)
    // The coarsest background (2×2 at LOD3 for a 256-block window) is resident.
    expect(stream.resident.has(chunkKey(3, 0, 0))).toBe(true)
    const ground = stream.sampleGround(128, 128)
    expect(ground?.surfY).toBeCloseTo(80, 5)
    // A second update with the same camera does not re-fetch residents.
    const fetchCount = added.length
    stream.update(128, 128, rect(0, 0, 256, 256))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(added.length).toBe(fetchCount)
    stream.dispose()
    expect(removed.length).toBe(added.length)
  })

  it('seeds an overview without fetching', async () => {
    const manifest = manifestOf(256)
    let fetches = 0
    const stream = new VoxelStream(manifest, {
      fetchChunk: async () => { fetches++; return new ArrayBuffer(0) },
      mesh: async () => emptyMesh,
      onAdd: () => {},
      onRemove: () => {},
      onVisibility: () => {},
      onStale: () => {},
    })
    await stream.seedOverview([0, 1].map((cx) => ({ bytes: new ArrayBuffer(0), cx, cz: 0, lod: 3 })))
    expect(fetches).toBe(0)
    expect(stream.resident.has(chunkKey(3, 0, 0))).toBe(true)
    expect(stream.resident.has(chunkKey(3, 1, 0))).toBe(true)
    const entries: ResidentChunk[] = [...stream.resident.values()]
    expect(entries.every((entry) => entry.lod === 3)).toBe(true)
    stream.dispose()
  })
})
