import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cityDisplayName, type CityPlan } from '../../api/city'
import type { MapMetadata } from '../map/types'
import { LoadingGlobe } from '../map/LoadingGlobe'

interface Props {
  meta?: MapMetadata
  elevation?: Blob
  lat: number
  lon: number
  city?: CityPlan
  phase: 'loading' | 'preparingScene' | 'preparingView'
}

export default function ExploreLoading({ elevation, meta, lat, lon, city, phase }: Props) {
  const { t } = useTranslation('map')
  const [entry] = useState({ lat, lon })

  return (
    <div className="pointer-events-none absolute inset-0 z-[460] flex flex-col items-center justify-center overflow-hidden text-slate-200"
      style={{ containerType: 'size', background: 'radial-gradient(ellipse at 50% 40%, #122a40, #080f1b 60%, #050a12)' }}>
      <LoadingGlobe elevation={elevation} meta={meta} lat={entry.lat} lon={entry.lon} marker />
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
