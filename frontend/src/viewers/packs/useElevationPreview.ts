import { useEffect, useRef, useState } from 'react'
import { generateAdaptiveTerrainScale } from '../map/utils/colorScales'
import type { ElevationRaster } from './elevationRaster'

/**
 * Paints an elevation raster with the terrain scale and returns the picture as
 * an object URL, or null before the first picture. A later raster replaces the
 * URL only once its picture is ready, so the map never shows a gap.
 *
 * `tag` names what the raster is registered on (for a region, its window). It
 * is stored with the URL it was painted for: the caller may then have moved on
 * to another raster while this URL is still the one on screen.
 */
export function useElevationPreview<T>(
  raster: ElevationRaster | null, min: number, max: number, sea: number, retainPreview = false, tag?: T,
): { url: string; tag?: T } | null {
  const [base, setBase] = useState<{ url: string; tag?: T } | null>(null)
  const tagRef = useRef(tag)
  tagRef.current = tag
  useEffect(() => () => { if (base) URL.revokeObjectURL(base.url) }, [base])
  useEffect(() => {
    if (!raster) {
      if (!retainPreview) setBase(null)
      return
    }
    const canvas = document.createElement('canvas')
    canvas.width = raster.width
    canvas.height = raster.height
    const context = canvas.getContext('2d')
    if (!context) return
    const image = context.createImageData(raster.width, raster.height)
    const lut = generateAdaptiveTerrainScale(min, max, sea)
    const bins = lut.length / 4 - 1
    raster.values.forEach((height, index) => {
      const offset = 4 * Math.round(bins * Math.max(0, Math.min(1, (height - min) / (max - min || 1))))
      image.data[index * 4] = lut[offset]
      image.data[index * 4 + 1] = lut[offset + 1]
      image.data[index * 4 + 2] = lut[offset + 2]
      image.data[index * 4 + 3] = 255
    })
    context.putImageData(image, 0, 0)
    let active = true
    const paintedFor = tagRef.current
    canvas.toBlob((blob) => {
      if (!active || !blob) return
      setBase({ url: URL.createObjectURL(blob), tag: paintedFor })
    })
    return () => { active = false }
  }, [raster, min, max, sea, retainPreview])
  return base
}
