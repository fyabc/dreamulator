/**
 * MapMinimap — bird's-eye view showing current viewport on the full map.
 *
 * Similar to EU4's minimap: renders a thumbnail of the heightmap with a
 * rectangle indicating the area currently visible in the main viewer.
 * The rectangle wraps horizontally (cylindrical projection).
 */

import { useEffect, useRef } from 'react'
import { mapFrame } from '../../viewers/map/utils/mapCoords'

/** Same flat land/sea tones as the map's `landsea` thematic layer. */
const LAND_RGB: [number, number, number] = [76, 175, 80]
const SEA_RGB: [number, number, number] = [21, 101, 192]

interface MapMinimapProps {
  elevation: Float32Array | null
  width: number
  height: number
  /** Sea level as a fraction of the elevation range (0–1), matching `elevation`. */
  seaLevelFraction: number
  /** Client-composed surface picture (store-driven palette): the minimap shows
   *  the same water, ice and biome colours as the main map. Without it the
   *  minimap falls back to a flat land/sea elevation split. */
  surfaceRgba?: { data: Uint8Array; width: number; height: number } | null
  mapCenter: { lon: number; lat: number }
  zoom: number
  containerWidth: number
  containerHeight: number
}

export default function MapMinimap({
  elevation,
  width: mapW,
  height: mapH,
  seaLevelFraction,
  surfaceRgba,
  mapCenter,
  zoom,
  containerWidth,
  containerHeight,
}: MapMinimapProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const thumbW = 180
  const thumbH = Math.round((mapH / mapW) * thumbW)

  // Render the client-composed surface when available (same palette as the
  // main map, single client source); otherwise a flat land/sea split.
  useEffect(() => {
    const canvas0 = canvasRef.current
    if (canvas0 && surfaceRgba) {
      const ctx0 = canvas0.getContext('2d')
      if (ctx0) {
        const img = ctx0.createImageData(thumbW, thumbH)
        for (let ty = 0; ty < thumbH; ty++) {
          for (let tx = 0; tx < thumbW; tx++) {
            const sx = Math.min(surfaceRgba.width - 1, Math.round((tx / thumbW) * surfaceRgba.width))
            const sy = Math.min(surfaceRgba.height - 1, Math.round((1 - ty / thumbH) * surfaceRgba.height))
            const si = (sy * surfaceRgba.width + sx) * 4
            const di = (ty * thumbW + tx) * 4
            img.data[di] = surfaceRgba.data[si]
            img.data[di + 1] = surfaceRgba.data[si + 1]
            img.data[di + 2] = surfaceRgba.data[si + 2]
            img.data[di + 3] = 255
          }
        }
        ctx0.putImageData(img, 0, 0)
      }
    }
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const paintElevation = () => {
      if (!elevation) return
      const imageData = ctx.createImageData(thumbW, thumbH)
      for (let ty = 0; ty < thumbH; ty++) {
        for (let tx = 0; tx < thumbW; tx++) {
          const sx = Math.min(mapW - 1, Math.round((tx / thumbW) * mapW))
          const sy = Math.min(mapH - 1, Math.round((ty / thumbH) * mapH))
          const val = elevation[sy * mapW + sx]
          const [r, g, b] = val > seaLevelFraction ? LAND_RGB : SEA_RGB
          const idx = (ty * thumbW + tx) * 4
          imageData.data[idx] = r
          imageData.data[idx + 1] = g
          imageData.data[idx + 2] = b
          imageData.data[idx + 3] = 255
        }
      }
      ctx.putImageData(imageData, 0, 0)
    }

    if (surfaceRgba) return
    ctx.clearRect(0, 0, thumbW, thumbH)
    paintElevation()
  }, [surfaceRgba, elevation, mapW, mapH, seaLevelFraction, thumbW, thumbH])

  // Compute viewport rectangle in minimap pixel coordinates
  const getViewportRects = () => {
    if (zoom <= 0) return []

    const { halfLon: halfW, halfLat: halfH } = mapFrame({ width: containerWidth, height: containerHeight }, zoom)

    const lonL = mapCenter.lon - halfW
    const lonR = mapCenter.lon + halfW
    const latT = mapCenter.lat + halfH  // top = higher latitude
    const latB = mapCenter.lat - halfH  // bottom = lower latitude

    // Normalised [0,1] → minimap pixels
    const nxL = ((lonL + 180) / 360) * thumbW
    const nxR = ((lonR + 180) / 360) * thumbW
    const nyT = ((90 - latT) / 180) * thumbH
    const nyB = ((90 - latB) / 180) * thumbH

    const left = Math.min(nxL, nxR)
    const right = Math.max(nxL, nxR)
    const top = Math.min(nyT, nyB)
    const bottom = Math.max(nyT, nyB)
    const w = right - left
    const h = bottom - top

    // Split into rects for horizontal wrapping
    const rects: { x: number; y: number; w: number; h: number }[] = []
    if (left >= 0 && right <= thumbW) {
      rects.push({ x: left, y: top, w, h })
    } else if (left < 0) {
      rects.push({ x: left + thumbW, y: top, w: -left, h })
      rects.push({ x: 0, y: top, w: right, h })
    } else if (right > thumbW) {
      rects.push({ x: left, y: top, w: thumbW - left, h })
      rects.push({ x: 0, y: top, w: right - thumbW, h })
    }
    return rects
  }

  const rects = getViewportRects()

  return (
    <div className="relative inline-block">
      <canvas
        ref={canvasRef}
        width={thumbW}
        height={thumbH}
        className="rounded border border-space-border"
        style={{ imageRendering: 'pixelated', width: thumbW, height: thumbH }}
      />
      {/* Viewport rectangle(s) */}
      <svg
        className="absolute inset-0 pointer-events-none"
        width={thumbW}
        height={thumbH}
      >
        {rects.map((r) => {
          // Inset and halo the frame: at zoom 1 it covers the whole minimap, where
          // an edge-centred stroke would be clipped and read as "no frame".
          const inset = 1.5
          const x = Math.max(0, r.x) + inset
          const y = Math.max(0, r.y) + inset
          const w = Math.max(1, r.w - inset * 2)
          const h = Math.max(1, r.h - inset * 2)
          return <g key={`${r.x}-${r.y}`}>
            <rect x={x} y={y} width={w} height={h} fill="none" stroke="#0b0d12" strokeWidth={3} strokeOpacity={0.75} />
            <rect x={x} y={y} width={w} height={h} fill="none" stroke="#ffffff" strokeWidth={1.5} strokeOpacity={0.95} />
          </g>
        })}
      </svg>
    </div>
  )
}
