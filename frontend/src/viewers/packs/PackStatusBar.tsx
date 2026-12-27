/**
 * PackStatusBar — hover readout for the region map: exact lon/lat plus the
 * kilometre offset from the window centre, the elevation colour scale and a
 * true ground scale bar.  One compact row, in the MapStatusBar style.
 */

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../../components/AtlasIcon'
import type { LonLat } from '../map/utils/mapCoords'
import { lonLatToKm, type PackWindow } from './packCoords'
import { scaleBar, scaleLabel } from './regionScaleBar'

interface PackStatusBarProps {
  hover: LonLat | null
  window: PackWindow
  /** Optional leading slot: the elevation colour scale of the base image. */
  legend?: ReactNode
  /** Persistent selection summary shown before the scale bar. */
  regionSummary?: string
  /** Small framing control rendered left of the selection summary. */
  leading?: ReactNode
  /** Ground scale (kilometres per CSS pixel) of the map; omitted hides the scale bar. */
  kmPerPx?: number
  /** Restores the default framing when provided. */
  onResetView?: () => void
}

/**
 * Classic alternating black/white bar, split into quarters.  The px width is
 * rounded to a whole pixel and then to a multiple of 4 so the segments are
 * exact; a one-metre border keeps it readable on the dark panel.
 */
function ScaleBar({ kmPerPx }: { kmPerPx: number }) {
  const bar = scaleBar(kmPerPx)
  if (!bar) return null
  const px = Math.max(8, Math.round(bar.px / 4) * 4)
  return <span className="flex items-center gap-1.5 whitespace-nowrap" title={`${Math.round(kmPerPx * 1000)} m / px`}>
    <span aria-hidden="true" className="flex h-2 overflow-hidden border border-gray-500"
      style={{ width: px, background: 'repeating-linear-gradient(to right, #fff 0 25%, #0b0f14 25% 50%)', backgroundSize: '200% 100%' }} />
    <span>{scaleLabel(bar.km)}</span>
  </span>
}

export default function PackStatusBar({ hover, window, legend, regionSummary, leading, kmPerPx, onResetView }: PackStatusBarProps) {
  const { t } = useTranslation('map')
  const trailing = <span className="ml-auto flex max-w-full items-center gap-1.5 sm:gap-3">
    {leading}
    {regionSummary && <span className="min-w-0 font-sans text-gray-300">{regionSummary}</span>}
    {kmPerPx != null && kmPerPx > 0 && <span className="hidden shrink-0 md:inline"><ScaleBar kmPerPx={kmPerPx} /></span>}
    {onResetView && <button type="button" onClick={onResetView}
      title={t('field.resetView')} aria-label={t('field.resetView')}
      className="inline-flex size-8 shrink-0 items-center md:size-5 justify-center rounded text-gray-500 hover:bg-space-surface hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
      <AtlasIcon name="undo" className="size-3" />
    </button>}
  </span>

  const km = hover ? lonLatToKm(hover, window) : null
  return (
    <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1 font-mono text-xs text-gray-400 sm:gap-x-3 sm:px-3">
      {legend}
      {kmPerPx != null && kmPerPx > 0 && <span className="ml-auto md:hidden"><ScaleBar kmPerPx={kmPerPx} /></span>}
      {hover && km && <>
        <span className="text-neon-cyan">
          {hover.lon.toFixed(4)}°, {hover.lat.toFixed(4)}°
        </span>
        <span className="hidden whitespace-nowrap sm:inline">
          ΔE {fmtOffset(km.x)} · ΔN {fmtOffset(km.y)}
        </span>
        <span className="ml-auto hidden whitespace-nowrap font-sans text-gray-400 xl:inline">{t('packs.lockPoint')}</span>
      </>}
      {trailing}
    </div>
  )
}

function fmtOffset(v: number): string {
  return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} km`
}
