import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../../components/AtlasIcon'
import { LoadingGlobe } from '../map/LoadingGlobe'
import type { PackWindow } from './packCoords'
import type { RegionElevationSource } from './useRegionElevationSource'

type Phase = 'locating' | 'elevation' | 'sampling' | 'drawing' | 'saved'

/** Show a locator only with the selected world's own georeferenced raster.
 * A standalone pack may not have one. Its location and size are still known. */
export default function RegionLoading({ window, source, phase }: {
  window?: PackWindow
  /** Undefined for a standalone region, null while its global raster loads. */
  source?: RegionElevationSource | null
  phase: Phase
}) {
  const { t, i18n } = useTranslation('map')
  const meta = useMemo(() => source ? {
    elevation_min_m: source.min, elevation_max_m: source.max, sea_level_m: source.sea,
  } : undefined, [source])
  const format = (n: number) => n.toLocaleString(i18n.language, { maximumFractionDigits: 2 })
  const coordinate = (n: number, negative: string, positive: string) =>
    Math.abs(n).toFixed(3) + '°' + (n < 0 ? negative : positive)
  return <div data-region-loading={phase}
    className="absolute inset-0 z-[510] flex flex-col items-center justify-center overflow-hidden text-center text-space-text"
    style={{ containerType: 'size', background: 'radial-gradient(ellipse at 50% 40%, #122a40, #080f1b 60%, #050a12)' }}>
    {window && source !== undefined ? <LoadingGlobe elevation={source?.blob} marker lat={window.centerLat} lon={window.centerLon}
      meta={meta} />
      : <div aria-hidden="true" className="relative grid aspect-square w-[min(26cqh,22cqw,88px)] place-items-center rounded-full bg-sky-200/5 text-neon-cyan">
        <AtlasIcon name="terrain" className="size-1/2" />
        <div className="absolute inset-0 rounded-full border border-sky-200/20 border-t-neon-cyan motion-safe:animate-spin" />
      </div>}
    <div className="mt-[min(5cqh,32px)] space-y-1 px-3 text-sm">
      {window && <>
        <div className="text-base font-semibold tabular-nums text-neon-cyan" dir="ltr">
          {format(window.extentKmX)} × {format(window.extentKmY)} km
        </div>
        <div className="font-mono text-xs text-sky-200/80" dir="ltr">
          {coordinate(window.centerLat, 'S', 'N')} · {coordinate(window.centerLon, 'W', 'E')}
        </div>
      </>}
      <div role="status" className="pt-1 text-gray-200">{t(`packs.loading.${phase}`)}</div>
    </div>
  </div>
}
