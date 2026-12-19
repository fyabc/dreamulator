import { describe, expect, it } from 'vitest'
import {
  climateTextureDimensions, importedRasterSpacingKm, meshTextureDimensions, rasterRowSpacingKm, terrainBaseFor,
  terrainSourceFor, terrainSourceOptions, truthRasterMeta,
} from './elevationSource'
import { getLayerTextures } from './layerBakes'
import type { CVTMesh, MapMetadata } from './types'

const meta: MapMetadata = {
  planet_id: 'earth', projection: 'equirectangular', width: 4096, height: 2048,
  elevation_min_m: -100, elevation_max_m: 100, sea_level_m: 0,
  voronoi_seed: 42, voronoi_num_cells: 256,
  elevation_import: { source_resolution: [4096, 2048], output_resolution: [4096, 2048], was_resampled: false },
}

describe('global elevation sources', () => {
  const ofImport = (hasRaster = true) => terrainSourceOptions(meta, true, hasRaster)

  it('defaults to the imported heightmap without changing native grid layers', () => {
    expect(ofImport()).toEqual(['mesh', 'raster'])
    expect(terrainSourceFor(ofImport(), meta, null)).toBe('raster')
    expect(terrainSourceFor(ofImport(), meta, 'gray')).toBe('raster')
    expect(terrainSourceFor(ofImport(), meta, 'mesh')).toBe('mesh')
    expect(terrainSourceFor(terrainSourceOptions(meta, false, true), meta, 'mesh')).toBe('raster')
    expect(terrainSourceFor(ofImport(false), meta, null)).toBe('mesh')
    expect(meshTextureDimensions(meta)).toEqual({ width: 2048, height: 1024 })
  })

  it('bakes generated worlds at 4K and keeps imported worlds at their capped native size', () => {
    expect(meshTextureDimensions(meta)).toEqual({ width: 2048, height: 1024 })
    const generated = { ...meta, elevation_import: null, width: 4096, height: 2048 }
    expect(meshTextureDimensions(generated)).toEqual({ width: 4096, height: 2048 })
    // The exchange width is a data budget, not a viewing budget: a 1536-wide
    // exchange (earthlike starter template) still bakes at 4K.
    const narrowExchange = { ...generated, width: 1536, height: 768 }
    expect(meshTextureDimensions(narrowExchange)).toEqual({ width: 4096, height: 2048 })
    // Smoothed climate layers use their own desktop 4K budget even when an
    // imported world's terrain texture stays at its 1536-wide native size.
    expect(climateTextureDimensions({ width: 1536, height: 768 }, true, 16384)).toEqual({ width: 4096, height: 2048 })
    expect(climateTextureDimensions({ width: 1536, height: 768 }, false, 16384)).toEqual({ width: 2048, height: 1024 })
    expect(climateTextureDimensions({ width: 1536, height: 1024 }, true, 16384)).toEqual({ width: 3072, height: 2048 })
    // A built world offers the model mesh on Terrain; the satellite picture is
    // its own composer-driven layer.
    expect(terrainSourceOptions(generated, true, true)).toEqual(['mesh'])
    expect(terrainSourceFor(['mesh'], generated, null)).toBe('mesh')
    expect(terrainSourceFor(['mesh'], generated, 'mesh')).toBe('mesh')
    expect(terrainSourceFor(['mesh'], generated, 'raster')).toBe('mesh')
    expect(terrainBaseFor('mesh', generated, true)).toBe('mesh')
    expect(terrainBaseFor('raster', meta, true)).toBe('raster')
  })

  it('prefers inherited ETOPO1 terrain without applying that default to replaced branch terrain', () => {
    const reference = { ...meta, planet_id: 'planet_earth', elevation_import: null, pipeline_version: 'etopo1-import' }
    const loaded = () => terrainSourceOptions(reference, true, true)
    const withoutRaster = () => terrainSourceOptions(reference, true, false)
    expect(terrainSourceFor(loaded(), reference, null)).toBe('raster')
    expect(terrainSourceFor(loaded(), reference, 'gray')).toBe('raster')
    expect(terrainSourceFor(loaded(), reference, 'mesh')).toBe('mesh')
    expect(terrainSourceFor(withoutRaster(), reference, 'gray')).toBe('mesh')
    expect(terrainSourceFor(withoutRaster(), reference, null)).toBe('mesh')
    const replaced = { ...reference, pipeline_version: undefined }
    expect(terrainSourceFor(terrainSourceOptions(replaced, true, true), replaced, 'gray')).toBe('mesh')
    expect(terrainSourceFor(terrainSourceOptions(reference, true, true), reference, 'raster')).toBe('raster')
  })

  it('offers the elevation truth only as a uint16 raster, and only where it can be decoded', () => {
    expect(truthRasterMeta(meta)).toBeNull()
    const retained = { ...meta, truth: { source: 'imported', path: 'source.png', width: 4096, height: 2048,
      encoding: { kind: 'retained_source' } } as unknown as MapMetadata['truth'] }
    expect(truthRasterMeta(retained)).toBeNull()
    const generated = { ...meta, elevation_import: null, truth: { source: 'generated', width: 8192, height: 4096,
      encoding: { dtype: 'uint16', offset_m: -7590, scale_m: 0.2 } } }
    expect(truthRasterMeta(generated)).toEqual({ width: 8192, height: 4096, minM: -7590, maxM: -7590 + 65535 * 0.2 })
    expect(terrainSourceOptions(generated, true, true)).toEqual(['mesh'])
    expect(terrainSourceOptions(generated, true, true, true)).toEqual(['mesh', 'truth'])
    expect(terrainSourceFor(['mesh', 'truth'], generated, 'truth')).toBe('truth')
    expect(terrainSourceFor(['mesh'], generated, 'truth')).toBe('mesh')
    expect(terrainBaseFor('truth', generated, true)).toBe('mesh')
  })

  it('estimates original row spacing only for a native-size imported raster', () => {
    expect(importedRasterSpacingKm(meta, 4096, 2048, 6371)).toBeCloseTo(9.773, 2)
    expect(importedRasterSpacingKm(meta, 2048, 1024, 6371)).toBeNull()
    expect(importedRasterSpacingKm({ ...meta, elevation_import: { ...meta.elevation_import!, was_resampled: true } },
      4096, 2048, 6371)).toBeNull()
    expect(importedRasterSpacingKm({ ...meta, elevation_import: null }, 4096, 2048, 6371)).toBeNull()
  })

  it('gives a truth-cut selection the row spacing of the truth raster', () => {
    expect(rasterRowSpacingKm(8192, 4096, 6816.97)).toBeCloseTo(5.2286, 3)
    expect(rasterRowSpacingKm(4096, 2048, 6371)).toBeCloseTo(9.773, 2)
  })

  it('shows raster detail even when every display pixel maps to the same cell', () => {
    const cvtMesh = { cells: [{ id: 0, lon: 0, lat: 0, elevation: 100, neighbors: [] }] } as unknown as CVTMesh
    const input = { cvtMesh, cellIdMap: new Uint32Array(8), width: 8, height: 4, meshWidth: 4, meshHeight: 2,
      elevation: Float32Array.from({ length: 32 }, (_, index) => index % 2), seaLevel: 0,
      elevMinM: -100, elevMaxM: 100, waterDepthFactor: 1, flipHorizontal: false }
    const raster = getLayerTextures({ ...input, terrainSource: 'raster' }).terrainThematic.image
    expect([raster.width, raster.height]).toEqual([8, 4])
    expect(raster.data.slice(0, 4)).not.toEqual(raster.data.slice(4, 8))
    const mesh = getLayerTextures({ ...input, terrainSource: 'mesh' }).terrainThematic.image
    expect([mesh.width, mesh.height]).toEqual([4, 2])
    expect(mesh.data.slice(0, 4)).toEqual(mesh.data.slice(4, 8))
  })
})
