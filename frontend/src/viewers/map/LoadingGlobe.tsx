import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MapMetadata } from './types'
import { DEFAULT_WATER_DEPTH_FACTOR, makeTerrainColor } from './utils/terrainColor'

type ElevationRange = Pick<MapMetadata, 'elevation_min_m' | 'elevation_max_m' | 'sea_level_m'>
type Raster = { w: number; h: number; data: Float32Array }

/** North-up orthographic preview, centred on the entry position. The
 * thumbnail uses display precision only and never feeds terrain sampling. */
function paintGlobe(canvas: HTMLCanvasElement, width: number, height: number, code: (index: number) => number,
  meta: ElevationRange, lat: number, lon: number) {
  const min = meta.elevation_min_m ?? -1
  const max = meta.elevation_max_m ?? 1
  const sea = meta.sea_level_m ?? 0
  const color = makeTerrainColor(min, max, sea, DEFAULT_WATER_DEPTH_FACTOR)
  const lut = Array.from({ length: 256 }, (_, i) => {
    const m = min + (max - min) * i / 255
    return color(m, m < sea)
  })
  const size = canvas.width
  const target = canvas.getContext('2d')!
  const image = target.createImageData(size, size)
  const sin = Math.sin(lat * Math.PI / 180)
  const cos = Math.cos(lat * Math.PI / 180)
  for (let row = 0; row < size; row++) {
    const north = 1 - (row + 0.5) * 2 / size
    for (let col = 0; col < size; col++) {
      const east = (col + 0.5) * 2 / size - 1
      const r2 = east * east + north * north
      if (r2 > 1) continue
      const front = Math.sqrt(1 - r2)
      const u = 0.5 + lon / 360 + Math.atan2(east, front * cos - north * sin) / (2 * Math.PI)
      const v = 0.5 - Math.asin(Math.max(-1, Math.min(1, north * cos + front * sin))) / Math.PI
      const x = Math.floor((u - Math.floor(u)) * width)
      const y = Math.round(v * (height - 1))
      const rgb = lut[code(y * width + x)]
      const light = 0.35 + 0.7 * Math.max(0, 0.8 * front + 0.42 * north - 0.42 * east)
      const i = 4 * (row * size + col)
      image.data[i] = rgb[0] * light
      image.data[i + 1] = rgb[1] * light
      image.data[i + 2] = rgb[2] * light
      image.data[i + 3] = 255
    }
  }
  target.putImageData(image, 0, 0)
}

export function LoadingGlobe({ elevation, meta, lat, lon, marker = false, still = false }: {
  elevation?: Blob | Raster
  meta?: ElevationRange
  lat: number
  lon: number
  marker?: boolean
  still?: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  // Keep the previous pass visible while the finer bitmap is decoding.
  const [bitmapReady, setBitmapReady] = useState<ElevationRange | null>(null)
  const size = marker ? 480 : 320
  const painted = Boolean(meta && elevation && (!(elevation instanceof Blob) || meta === bitmapReady))

  // Finish the small preview in the same paint as the decoded raster. Otherwise
  // the next mesh update can keep a blank canvas onscreen for a long task.
  useLayoutEffect(() => {
    if (!elevation || elevation instanceof Blob || !meta || !canvas.current) return
    paintGlobe(canvas.current, elevation.w, elevation.h, i => Math.round(elevation.data[i] * 255), meta, lat, lon)
  }, [elevation, meta, lat, lon])

  // Region and explorer views have an encoded PNG. Decode a display-sized copy.
  useEffect(() => {
    if (!(elevation instanceof Blob) || !meta) return
    if (typeof createImageBitmap !== 'function') return
    let disposed = false
    void createImageBitmap(elevation, {
      resizeWidth: 1024, resizeHeight: 512, resizeQuality: 'low', colorSpaceConversion: 'none',
    }).then(bitmap => {
      try {
        if (disposed || !canvas.current) return
        const source = document.createElement('canvas')
        source.width = bitmap.width
        source.height = bitmap.height
        const ctx = source.getContext('2d')!
        ctx.drawImage(bitmap, 0, 0)
        const gray = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data
        paintGlobe(canvas.current, bitmap.width, bitmap.height, i => gray[i * 4], meta, lat, lon)
        setBitmapReady(meta)
      } finally {
        bitmap.close()
      }
    }).catch(() => { /* The phase and coordinates remain visible without a preview. */ })
    return () => { disposed = true }
  }, [elevation, meta, lat, lon])

  return (
    <div aria-hidden="true" className="relative aspect-square shrink-0 rounded-full border border-sky-200/20 shadow-[0_0_55px_#4291ce40]"
      style={{ width: still ? '100%' : 'min(54cqh, 66cqw, 360px)' }}>
      <canvas ref={canvas} width={size} height={size} data-preview={painted}
        className={`h-full w-full rounded-full ${marker ? 'motion-safe:transition-opacity duration-300' : ''} ${painted ? 'opacity-100' : 'opacity-0'}`} />
      <div className="absolute inset-0 rounded-full shadow-[inset_0_0_14px_#9cd9ff66]" />
      {!still && <div className="absolute -inset-3 rounded-full border border-sky-200/10 border-t-sky-200/80 motion-safe:animate-spin"
        style={{ animationDuration: '3s' }} />}
      {(marker || still) && !painted && <div className="absolute inset-0 overflow-hidden rounded-full bg-sky-200/5">
        <div className="absolute inset-y-0 inset-x-1/4 rounded-[50%] border-x border-sky-200/15" />
        <div className="absolute inset-x-0 inset-y-1/4 border-y border-sky-200/15" />
        <div className="absolute inset-y-0 left-1/2 border-l border-sky-200/15" />
        <div className="absolute inset-x-0 top-1/2 border-t border-sky-200/15" />
      </div>}
      {marker && painted && <div className="absolute left-1/2 top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-amber-400 shadow-[0_0_5px_#000]">
        <div className="absolute -inset-1 rounded-full border border-white motion-safe:animate-ping" />
      </div>}
    </div>
  )
}
