import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { heightmapStats, isBinaryOutline, rangeMapping, readHeightmapInput } from '../projects/heightmapWorld'
import { hasSampleScale, sampleFile, sampleHash, sampleScale } from './terrainSample'

async function sample(name: string) {
  const bytes = await readFile(new URL(name, import.meta.url))
  return readHeightmapInput(new Blob([new Uint8Array(bytes)], { type: 'image/png' }), name)
}

it('ships the calibrated heightmap and a matching black-and-white coastline', async () => {
  const height = await sample(sampleFile)
  const outline = await sample('bay-outline.png')
  expect(height.sha256).toBe(sampleHash)
  expect(height.raster).toMatchObject({ width: 2048, height: 1024, depth: 16 })
  expect(outline.raster).toMatchObject({ width: 2048, height: 1024 })
  expect(isBinaryOutline(outline)).toBe(true)
  const mapping = rangeMapping(sampleScale)
  expect(hasSampleScale(mapping)).toBe(true)
  expect(hasSampleScale(rangeMapping({ ...sampleScale, seaLevelM: 10 }))).toBe(false)
  const stats = heightmapStats(height, mapping)
  expect(Math.round(stats!.minM)).toBe(-8617)
  expect(Math.round(stats!.maxM)).toBe(6345)
  const { elevMinM, elevMaxM, seaLevelM } = sampleScale
  const waterline = (seaLevelM - elevMinM) / (elevMaxM - elevMinM) * 65535
  expect(height.raster.values.every((v, i) => (v > waterline) === (outline.raster.values[i] > 0))).toBe(true)
})
