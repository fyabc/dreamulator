import { useEffect, useMemo, useState } from 'react'
import * as THREE from 'three'
import type { MapMetadata } from './types'

/**
 * L1 display raster consumption.
 *
 * The backend renders a viewing raster (16K colour JPEG) separately from the
 * 4K exchange heightmap.  The viewer decodes it at the largest tier the device
 * can hold: 16K needs a 512 MB RGBA8 texture plus mipmaps, so it is only used
 * when the GPU reports support and the layout is the desktop one.  Any miss
 * (no display product, decode failure, small device) falls back to the existing
 * per-cell bake path.
 */
export type DisplayTier =
  | { source: 'display'; width: number; height: number }
  | { source: 'bake' }

const MIN_TIER_WIDTH = 2048
const TIER_WIDTHS = [16384, 8192, 4096, 2048]

let cachedMaxTextureSize: number | null = null

/** GPU maximum texture side; 4096 when no context is available (tests, SSR). */
export function maxTextureSize(): number {
  if (cachedMaxTextureSize !== null) return cachedMaxTextureSize
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
    cachedMaxTextureSize = gl ? Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) : 4096
  } catch {
    cachedMaxTextureSize = 4096
  }
  return cachedMaxTextureSize
}

export interface DisplayCaps {
  maxTextureSize: number
  lowMemory: boolean
  isDesktop: boolean
}

/** Choose the display source and size for this device. */
export function displayTextureTier(meta: MapMetadata | undefined, caps: DisplayCaps): DisplayTier {
  const width = meta?.display_width ?? 0
  const height = meta?.display_height ?? 0
  if (!meta?.display_color || width <= 0 || height <= 0 || width !== 2 * height) {
    return { source: 'bake' }
  }
  const limit = caps.lowMemory ? MIN_TIER_WIDTH : caps.isDesktop ? Math.min(width, caps.maxTextureSize) : Math.min(width, 4096)
  const tierWidth = TIER_WIDTHS.find(candidate => candidate <= limit && candidate >= MIN_TIER_WIDTH)
  if (tierWidth === undefined) return { source: 'bake' }
  return { source: 'display', width: tierWidth, height: tierWidth / 2 }
}

/** Decode the JPEG at the chosen tier, off the main thread when supported. */
export async function decodeDisplayTexture(blob: Blob, tier: DisplayTier): Promise<ImageBitmap | null> {
  if (tier.source !== 'display') return null
  try {
    return await createImageBitmap(blob, {
      resizeWidth: tier.width,
      resizeHeight: tier.height,
      resizeQuality: 'high',
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
      // WebGL ignores texture.flipY for ImageBitmap sources, so flip at decode
      // time to match baked DataTextures (v = 0 south, v = 1 north).
      imageOrientation: 'flipY',
    })
  } catch {
    return null
  }
}

export interface DisplayTextureState {
  texture: THREE.Texture | null
  tier: DisplayTier
  failed: boolean
}

/** Decode and wrap the display colour image; null until ready or on failure. */
export function useDisplayTexture(
  meta: MapMetadata | undefined,
  blob: Blob | null,
  caps: { lowMemory: boolean; isDesktop: boolean },
): DisplayTextureState {
  const tier = useMemo(
    () => displayTextureTier(meta, { ...caps, maxTextureSize: maxTextureSize() }),
    [meta, caps.lowMemory, caps.isDesktop],
  )
  const [texture, setTexture] = useState<THREE.Texture | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setTexture(null)
    setFailed(false)
    if (!blob || tier.source !== 'display') return
    let cancelled = false
    let created: THREE.Texture | null = null
    void decodeDisplayTexture(blob, tier).then(bitmap => {
      if (cancelled || !bitmap) {
        if (!cancelled) setFailed(true)
        return
      }
      created = new THREE.Texture(bitmap)
      created.flipY = false
      created.wrapS = THREE.RepeatWrapping
      created.wrapT = THREE.ClampToEdgeWrapping
      created.colorSpace = THREE.SRGBColorSpace
      created.generateMipmaps = true
      created.minFilter = THREE.LinearMipmapLinearFilter
      created.magFilter = THREE.LinearFilter
      created.needsUpdate = true
      setTexture(created)
    })
    return () => {
      cancelled = true
      created?.dispose()
      if (created?.image instanceof ImageBitmap) created.image.close()
    }
  }, [blob, tier])

  return { texture, tier, failed }
}
