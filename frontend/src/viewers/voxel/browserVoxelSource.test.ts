import { describe, expect, it } from 'vitest'
import { createBrowserVoxelSource } from './browserVoxelSource.ts'
import { computeWindowScalars } from '../../voxel-core/voxelFields.ts'
import { recipe } from '../../voxel-core/voxelRecipe.ts'
import { sampleGlobalElevation, type ElevationRaster } from '../packs/elevationRaster'
import { regionPackWindow } from '../map/regionWindow'

function truthRaster(): ElevationRaster {
  const width = 512
  const height = 256
  const values = new Float32Array(width * height)
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      values[row * width + col] = 400 * Math.sin(col / 40) * Math.cos(row / 30) - 100
    }
  }
  return { width, height, values }
}

const selection = { lat: 10, lon: 20, spanKm: 120 }

describe('browserVoxelSource', () => {
  it('manifest mirrors the shared core scalars and snaps to whole chunks', () => {
    const source = createBrowserVoxelSource({
      truth: truthRaster(), selection, radiusKm: 6371, tier: '90m', seed: 42, trees: true,
    })
    const m = source.manifest
    expect(m.blocksX % 16).toBe(0)
    expect(m.blocksZ % 16).toBe(0)
    expect(m.blocksX).toBeLessThanOrEqual(recipe.browserVoxel.maxSide)
    expect(m.climateDriven).toBe(false)
    expect(m.hydrology).toBe(false)
    expect(m.fingerprint.startsWith('browser-')).toBe(true)
    // Isotropic pitch: both axes share the same metres per column.
    expect(m.window.spanKm * 1000 / m.blocksX).toBeCloseTo(m.window.spanKmY * 1000 / m.blocksZ, 6)
    expect(m.hScaleM).toBeCloseTo(m.window.spanKm * 1000 / m.blocksX, 6)
    expect(m.lodGrids[0]).toEqual([m.blocksZ / 16, m.blocksX / 16])
  })

  it('caps the grid and declares the coarser effective pitch', () => {
    const wide = { lat: 0, lon: 0, spanKm: 400, spanKmY: 400 }
    const source = createBrowserVoxelSource({
      truth: truthRaster(), selection: wide, radiusKm: 6371, tier: '90m', seed: 42, trees: true,
    })
    const m = source.manifest
    expect(m.blocksX).toBe(recipe.browserVoxel.maxSide)
    expect(m.hScaleM).toBeGreaterThan(89.84)
  })

  it('fingerprint is stable for identical inputs and changes with the seed', () => {
    const a = createBrowserVoxelSource({ truth: truthRaster(), selection, radiusKm: 6371, tier: '90m', seed: 42, trees: true })
    const b = createBrowserVoxelSource({ truth: truthRaster(), selection, radiusKm: 6371, tier: '90m', seed: 42, trees: true })
    const c = createBrowserVoxelSource({ truth: truthRaster(), selection, radiusKm: 6371, tier: '90m', seed: 43, trees: true })
    expect(a.manifest.fingerprint).toBe(b.manifest.fingerprint)
    expect(a.manifest.fingerprint).not.toBe(c.manifest.fingerprint)
  })

  it('scalars equal the shared core computed on the sampled window', () => {
    const source = createBrowserVoxelSource({ truth: truthRaster(), selection, radiusKm: 6371, tier: '90m', seed: 42, trees: true })
    const m = source.manifest
    // Re-derive the sampled window exactly as the source does and compare scalars.
    const frame = regionPackWindow({ ...selection, spanKm: m.window.spanKm, spanKmY: m.window.spanKmY }, 6371)
    const raster = sampleGlobalElevation(truthRaster(), frame, Math.max(m.blocksX, m.blocksZ), false)
    const scalars = computeWindowScalars(raster.values, m.blocksZ, m.blocksX, {
      spanKm: m.window.spanKm, spanKmY: m.window.spanKmY, temp: null,
    })
    expect(m.vScale).toBe(scalars.vScale)
    expect(m.effSnowline).toBe(scalars.effSnowline)
    expect(m.baseLandY).toBe(scalars.baseLandY)
    expect(m.beachBand).toBe(scalars.beachBand)
  })
})
