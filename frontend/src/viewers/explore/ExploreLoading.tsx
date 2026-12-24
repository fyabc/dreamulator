import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cityDisplayName, type CityPlan } from '../../api/city'
import type { MapMetadata } from '../map/types'
import { DEFAULT_WATER_DEPTH_FACTOR, makeTerrainColor } from '../map/utils/terrainColor'

interface Props {
  meta?: MapMetadata
  elevation?: Blob
  lat: number
  lon: number
  city?: CityPlan
  phase: 'loading' | 'preparingScene' | 'preparingView'
}

/** North-up orthographic preview, centred on the entry position. The
 * thumbnail uses display precision only and never feeds terrain sampling. */
function paintGlobe(canvas: HTMLCanvasElement, bitmap: ImageBitmap, meta: MapMetadata, lat: number, lon: number) {
  const { width, height } = bitmap
  const source = document.createElement('canvas')
  source.width = width
  source.height = height
  const ctx = source.getContext('2d')!
  ctx.drawImage(bitmap, 0, 0)
  const gray = ctx.getImageData(0, 0, width, height).data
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
      const rgb = lut[gray[4 * (y * width + x)]]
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

export default function ExploreLoading({ elevation, meta, lat, lon, city, phase }: Props) {
  const { t } = useTranslation('map')
  const canvas = useRef<HTMLCanvasElement>(null)
  const [entry] = useState({ lat, lon })
  const [painted, setPainted] = useState(false)
  useEffect(() => {
    if (!elevation || !meta || typeof createImageBitmap !== 'function') return
    let disposed = false
    void createImageBitmap(elevation, {
      resizeWidth: 1024, resizeHeight: 512, resizeQuality: 'low', colorSpaceConversion: 'none',
    }).then(bitmap => {
      try {
        if (disposed || !canvas.current) return
        paintGlobe(canvas.current, bitmap, meta, entry.lat, entry.lon)
        setPainted(true)
      } finally {
        bitmap.close()
      }
    }).catch(() => { /* The phase and coordinates remain visible without a preview. */ })
    return () => { disposed = true }
  }, [elevation, meta, entry])

  return (
    <div className="pointer-events-none absolute inset-0 z-[460] flex flex-col items-center justify-center overflow-hidden text-slate-200"
      style={{ containerType: 'size', background: 'radial-gradient(ellipse at 50% 40%, #122a40, #080f1b 60%, #050a12)' }}>
      <div aria-hidden="true" className="relative aspect-square shrink-0 rounded-full border border-sky-200/20 shadow-[0_0_55px_#4291ce40]"
        style={{ width: 'min(54cqh, 66cqw, 360px)' }}>
        <canvas ref={canvas} width={480} height={480} data-preview={painted}
          className={`h-full w-full rounded-full motion-safe:transition-opacity duration-300 ${painted ? 'opacity-100' : 'opacity-0'}`} />
        <div className="absolute inset-0 rounded-full shadow-[inset_0_0_14px_#9cd9ff66]" />
        <div className="absolute -inset-3 rounded-full border border-sky-200/10 border-t-sky-200/80 motion-safe:animate-spin"
          style={{ animationDuration: '3s' }} />
        <div className="absolute left-1/2 top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-amber-400 shadow-[0_0_5px_#000]">
          <div className="absolute -inset-1 rounded-full border border-white motion-safe:animate-ping" />
        </div>
      </div>
      <div className="mt-9 text-center text-sm tracking-wide">
        {city && <div className="mb-1 text-lg font-semibold">{cityDisplayName(city.settlement, tier => t(`settlement.tierLabel.${tier}`))}</div>}
        <div className="font-mono text-xs text-sky-200/80" dir="ltr">
          {Math.abs(entry.lat).toFixed(3)}°{entry.lat < 0 ? 'S' : 'N'} · {Math.abs(entry.lon).toFixed(3)}°{entry.lon < 0 ? 'W' : 'E'}
        </div>
        <div role="status" className="mt-3">{t(`explore.${phase}`)}</div>
      </div>
    </div>
  )
}
