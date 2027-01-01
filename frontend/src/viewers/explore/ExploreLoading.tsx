import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cityDisplayName, type CityCatalogSettlement } from '../../api/city'
import type { MapMetadata } from '../map/types'
import type { SurfaceProgress } from './useExploreSurface'
import { LoadingGlobe } from '../map/LoadingGlobe'
import './exploreLoading.css'

interface Props {
  meta?: MapMetadata
  elevation?: Blob
  lat: number
  lon: number
  city?: CityCatalogSettlement
  progress?: SurfaceProgress
  phase: 'loading' | 'preparingScene' | 'preparingView'
}

export default function ExploreLoading({ elevation, meta, lat, lon, city, phase, progress }: Props) {
  const { t } = useTranslation('map')
  const downloading = phase === 'loading' && progress && progress.bytes < progress.total
  const percent = downloading ? Math.floor(100 * progress.bytes / progress.total) : 0
  const label = phase !== 'loading' || !progress ? t(`explore.${phase}`)
    : downloading ? t('explore.downloadSurface') : t('explore.decodeSurface')
  const [entry] = useState({ lat, lon })

  return (
    <div className="pointer-events-none absolute inset-0 z-[460] grid place-items-center overflow-hidden text-slate-200"
      style={{ containerType: 'size', background: 'radial-gradient(ellipse at 50% 40%, #122a40, #080f1b 60%, #050a12)' }}>
      <div className="explore-loading-layout">
        <LoadingGlobe elevation={elevation} meta={meta} lat={entry.lat} lon={entry.lon} marker />
        <div className="w-[min(78cqw,19rem)] text-center text-sm tracking-wide">
          {city && <div className="mb-1 text-lg font-semibold">{cityDisplayName(city, tier => t(`settlement.tierLabel.${tier}`))}</div>}
          <div className="font-mono text-xs text-sky-200/80" dir="ltr">
            {Math.abs(entry.lat).toFixed(3)}°{entry.lat < 0 ? 'S' : 'N'} · {Math.abs(entry.lon).toFixed(3)}°{entry.lon < 0 ? 'W' : 'E'}
          </div>
          <div role="status" className="mt-3">{label}</div>
          <div className="h-10 pt-3">
            {downloading && <>
              <div role="progressbar" aria-label={label} aria-valuenow={percent}
                className="h-1 overflow-hidden rounded-full bg-sky-100/15">
                <div className="h-full rounded-full bg-teal-200 motion-safe:transition-[width]"
                  style={{ width: `${percent}%` }} />
              </div>
              <div className="mt-1.5 flex justify-between font-mono text-xs tabular-nums text-sky-200/80" dir="ltr">
                <span>{(progress.bytes / 1048576).toFixed(1)} / {(progress.total / 1048576).toFixed(1)} MiB</span>
                <span className="text-teal-200">{percent}%</span>
              </div>
            </>}
          </div>
        </div>
      </div>
    </div>
  )
}
