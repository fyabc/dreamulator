import { describe, expect, it } from 'vitest'
import { nativeSubdivisionPlan } from '../../td-core/nativeScale'
import type { NativeManifest } from '../../td-core/nativeSurface'
import { repositoryTilePixels } from '../../td-core/tdWindow'
import { nativeCharts } from '../packs/nativeRefinementWindow'
import { pxToLonLat } from '../packs/packCoords'
import { exploreCoverage, explorePixel, exploreWindow, intersects } from './exploreRefinement'

const repository = { id: 'server', latMin: 39, latMax: 41, lonMin: 179, lonMax: 181 }

describe('shared region and explorer terrain', () => {
  it('round trips projected and native pixel centres across the date line on a non-Earth sphere', () => {
    expect(intersects(repository, -180, -179.5, 40, 42)).toBe(true)
    expect(intersects(repository, 0, 10, 40, 42)).toBe(false)
    for (const box of [repository, { ...repository, nativeWeight: () => 1 }]) {
      const frame = exploreWindow(box, 6816.97)
      for (const [col, row] of [[0, 0], [47, 65], [126, 84]]) {
        const point = pxToLonLat(col, row, 127, 85, frame)
        const pixel = explorePixel(frame, point.lon, point.lat, 127, 85)
        expect(pixel?.col).toBeCloseTo(col, 8)
        expect(pixel?.row).toBeCloseTo(row, 8)
      }
    }
  })

  it('reads fixed browser tiles without a server and respects the selected backend', async () => {
    const tile = { chartId: 'mid_n', row: 14, col: 189, id: 'browser', scope: 'world',
      signature: 'inputs', radiusKm: 6371, tier: '90m' as const, latentBatchSize: 1 as const,
      data: new Blob([new Float32Array(repositoryTilePixels ** 2).fill(70)]) }
    const sources = { browserTiles: [tile], preferBrowser: true }
    const [box] = exploreCoverage(sources, [], '90m', 6371)
    const raster = await box.load!(exploreWindow(box, 6371), 128)
    expect(raster?.values[64 * 128 + 64]).toBeCloseTo(70)
    expect(exploreCoverage(sources, [], '30m', 6371)).toEqual([])
    expect(exploreCoverage(sources, [repository], '90m', 6371)[0].id).toBe(box.id)
    expect(exploreCoverage({ ...sources, preferBrowser: false }, [repository], '90m', 6371)[0]).toBe(repository)
  })

  it('excludes candidates and resolves adopted records from fine to coarse without fetching rasters', () => {
    const scale = nativeSubdivisionPlan(1, 8).subdivisions_per_native_pixel
    const manifest: NativeManifest = { schema: 'dreamulator-terrain-native-authority-v1', grid_version: 'a'.repeat(64),
      native_shape_yx: [8, 16], registration: 'global-equirectangular-pixel-centre', radius_km: 1,
      source_elevation_sha256: 'b'.repeat(64), subdivisions_per_native_pixel: scale, records: {} }
    let parent: string | null = null
    for (const level of ['overview', 'intermediate', '90m', '30m'] as const) {
      const side = scale[level]
      const digest = String(Object.keys(manifest.records).length).repeat(64)
      manifest.records[level] = { level, box_yx: [0, 0, side, side], encoding: 'float32-le-m',
        path: `assets/${digest}.f32`, sha256: digest, parent,
        parent_sha256: parent ? manifest.records[parent].sha256 : null,
        state: level === 'overview' ? 'reference' : level === '30m' ? 'candidate' : 'adopted' }
      parent = level
    }
    const sources = { native: { manifest, revision: 'version', url: 'https://example.test/native.json' },
      browserTiles: [], preferBrowser: false }
    expect(nativeCharts(manifest, '30m')).toEqual([])
    expect(exploreCoverage(sources, [], '30m', 1).map(box => box.id)).toEqual([
      'native/version/90m', 'native/version/intermediate',
    ])
    manifest.records['30m'].state = 'adopted'
    expect(exploreCoverage(sources, [], '30m', 1)[0].id).toBe('native/version/30m')
    expect(exploreCoverage(sources, [], '30m', 2)).toEqual([])
    manifest.records['30m'].parent_sha256 = 'e'.repeat(64)
    expect(() => exploreCoverage(sources, [], '30m', 1)).toThrow(/parent mismatch/)
  })
})
