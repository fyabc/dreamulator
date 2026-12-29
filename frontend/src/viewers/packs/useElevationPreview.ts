import { useEffect, useRef, useState } from 'react'
import { paintRelief, type ReliefStyle } from './regionRelief'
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
  raster: ElevationRaster | null, min: number, max: number, sea: number, retainPreview = false, tag?: T, style?: ReliefStyle,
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
    paintRelief(canvas, raster, min, max, sea, style)
    let active = true
    const paintedFor = tagRef.current
    canvas.toBlob((blob) => {
      if (!active || !blob) return
      setBase({ url: URL.createObjectURL(blob), tag: paintedFor })
    })
    return () => { active = false }
  }, [raster, min, max, sea, retainPreview, style])
  return base
}
