/**
 * Truth base: the elevation truth decoded in the browser and baked into a
 * terrain picture the renderer can sample like the display raster.
 */

import { useEffect, useMemo } from 'react'
import * as THREE from 'three'
import { withGlobalAnisotropy } from './textureQuality'
import { readElevationPng } from '../packs/elevationRaster'
import type { ElevationRaster } from './elevationSource'
import { bakeTerrainPicture, downsampleRaster } from './truthBaseImage'

/** The decoded truth with its terrain picture. */
export interface TruthBase {
  /** Normalised elevation with its metre range, for cursor readouts. */
  raster: ElevationRaster
  /** RGBA terrain picture, first row = south, coastline stroke merged in. */
  rgba: Uint8Array
}

export interface TruthRasterMeta {
  width: number
  height: number
  minM: number
  maxM: number
}

async function decodeHere(blob: Blob, meta: TruthRasterMeta, seaLevel: number, tier: number): Promise<TruthBase> {
  const { values, width, height } = await readElevationPng(blob, 0, 1)
  let raster: ElevationRaster = { data: values, width, height, minM: meta.minM, maxM: meta.maxM }
  const factor = Math.round(width / tier)
  if (factor > 1) raster = downsampleRaster(raster, factor)
  return { raster, rgba: bakeTerrainPicture(raster, seaLevel) }
}

/** Decode the truth PNG and bake its terrain picture, off the main thread. */
export function decodeTruthBase(blob: Blob, meta: TruthRasterMeta, seaLevel: number, tier: number): Promise<TruthBase> {
  if (typeof Worker === 'undefined') return decodeHere(blob, meta, seaLevel, tier)
  return new Promise<TruthBase>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./truthBase.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      decodeHere(blob, meta, seaLevel, tier).then(resolve, reject)
      return
    }
    worker.onmessage = ({ data }: MessageEvent<Partial<TruthBase> & { error?: string }>) => {
      worker.terminate()
      if (data.error || !data.raster || !data.rgba) reject(new Error(data.error ?? 'The elevation truth could not be decoded'))
      else resolve({ raster: data.raster, rgba: data.rgba })
    }
    worker.onerror = () => {
      worker.terminate()
      decodeHere(blob, meta, seaLevel, tier).then(resolve, reject)
    }
    worker.postMessage({ blob, minM: meta.minM, maxM: meta.maxM, tier, seaLevel })
  })
}

/** Texture of a baked terrain picture, sampled like the baked layer textures. */
export function makeTruthTexture(rgba: Uint8Array, width: number, height: number): THREE.DataTexture {
  const texture = new THREE.DataTexture(rgba as unknown as BufferSource, width, height, THREE.RGBAFormat)
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.ClampToEdgeWrapping
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = true
  texture.colorSpace = THREE.SRGBColorSpace
  withGlobalAnisotropy(texture)
  texture.needsUpdate = true
  return texture
}

/** The truth picture as a texture, released when it is no longer shown. */
export function useTruthTexture(base: TruthBase | null | undefined): THREE.Texture | null {
  const texture = useMemo(
    () => base ? makeTruthTexture(base.rgba, base.raster.width, base.raster.height) : null,
    [base],
  )
  useEffect(() => () => texture?.dispose(), [texture])
  return texture
}
