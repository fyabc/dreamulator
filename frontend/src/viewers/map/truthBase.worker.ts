/**
 * Truth base worker: decodes the elevation truth PNG and bakes the terrain
 * picture from it.  Both passes touch every pixel of an 8192 × 4096 raster,
 * which would freeze the main thread for about a second.
 */

import { readElevationPng } from '../packs/elevationRaster'
import type { ElevationRaster } from './elevationSource'
import { bakeTerrainPicture, downsampleRaster } from './truthBaseImage'

interface Request {
  blob: Blob
  /** Decoded elevation range in metres (the PNG carries normalised codes). */
  minM: number
  maxM: number
  /** Target picture width; the raster is box-downsampled when it is finer. */
  tier: number
  seaLevel: number
}

self.onmessage = async ({ data }: MessageEvent<Request | { blob: Blob }>) => {
  const scope = self as unknown as Worker
  try {
    const { values, width, height } = await readElevationPng(data.blob, 0, 1)
    if (!('tier' in data)) {
      scope.postMessage({ data: values, width, height }, [values.buffer])
      return
    }
    let raster: ElevationRaster = { data: values, width, height, minM: data.minM, maxM: data.maxM }
    const factor = Math.round(width / data.tier)
    if (factor > 1) raster = downsampleRaster(raster, factor)
    const rgba = bakeTerrainPicture(raster, data.seaLevel)
    scope.postMessage({ raster, rgba }, [raster.data.buffer, rgba.buffer])
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
