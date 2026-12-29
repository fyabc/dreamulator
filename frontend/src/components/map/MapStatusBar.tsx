/**
 * MapStatusBar — shows cursor position, elevation, and hovered cell data.
 *
 * When a cell is hovered, displays geographic + geological properties.
 * Otherwise shows a placeholder prompt.
 */

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'
import { settlementDisplayName, type SettlementRecord } from '../../api/settlements'
import type { CursorInfo } from './MapViewer'
import type { VoronoiCell } from '../../viewers/map/types'
import { sampleTemperature, type TemperaturePreview } from '../../playground/temperaturePreview'

const CRUST_LABELS: Record<string, string> = {
  continental: 'crust.continental',
  oceanic: 'crust.oceanic',
  transitional: 'crust.transitional',
}

interface MapStatusBarProps {
  cursor: CursorInfo | null
  zoom: number
  /** Currently hovered Voronoi cell (from cvtMesh) for geological info. */
  hoveredCell: VoronoiCell | null
  selectedSettlement?: SettlementRecord | null
  trial?: TemperaturePreview | null
  /** Compact colour-scale legend rendered in the bar. */
  legend?: ReactNode
  /** Restores the map or globe to its initial centre and zoom. */
  onResetView?: () => void
}

export default function MapStatusBar({
  cursor,
  zoom,
  hoveredCell,
  selectedSettlement,
  trial,
  legend,
  onResetView,
}: MapStatusBarProps) {
  const { t } = useTranslation('map')

  const crustLabel = hoveredCell?.crust_type
    ? (CRUST_LABELS[hoveredCell.crust_type] ? t(CRUST_LABELS[hoveredCell.crust_type]) : hoveredCell.crust_type)
    : '—'

  if (selectedSettlement || !cursor) {
    const message = selectedSettlement
      ? t('settlement.selectedHint', {
        name: settlementDisplayName(selectedSettlement, tier => t(`settlement.tierLabel.${tier}`)),
      })
      : t('status.hoverPrompt')
    return (
      <div className="flex items-center gap-4 px-3 py-1.5 bg-space-panel/80 border-t border-space-border text-xs text-gray-500 font-mono">
        {legend && <>{legend}<span className="text-gray-700">|</span></>}
        <span className={selectedSettlement ? 'truncate font-sans text-neon-cyan' : ''} title={message}>{message}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <span className="text-gray-600">{t('field.zoom')} {zoom.toFixed(1)}x</span>
          {onResetView && <button type="button" onClick={onResetView}
            title={t('field.resetView')} aria-label={t('field.resetView')}
            className="inline-flex size-5 items-center justify-center rounded text-gray-500 hover:bg-space-surface hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
            <AtlasIcon name="undo" className="size-3" />
          </button>}
        </span>
      </div>
    )
  }

  return (
    <div className="flex items-center gap-3 px-3 py-1.5 bg-space-panel/80 border-t border-space-border text-xs text-gray-400 font-mono">
      {legend && <>{legend}<span className="text-gray-700">|</span></>}
      <span>
        {t('field.longitude')} {cursor.lon.toFixed(2)}°
      </span>
      <span className="text-gray-600">|</span>
      <span>
        {t('field.latitude')} {cursor.lat.toFixed(2)}°
      </span>
      <span className="text-gray-600">|</span>
      <span
        className={
          cursor.elevationM >= 0 ? 'text-green-400' : 'text-blue-400'
        }
      >
        {t('field.elevation')} {cursor.elevationM >= 0 ? '+' : ''}
        {cursor.elevationM.toFixed(1)}m
      </span>
      {trial && <>
        <span className="text-gray-600">|</span>
        <span className="text-amber-200">{t('playground:trial.temperatureLayer')} {sampleTemperature(trial.field, cursor).toFixed(1)} °C</span>
      </>}

      {hoveredCell && (
        <>
          <span className="text-gray-600">|</span>
          <span className="text-amber-300/80">
            {t('field.crust')} {crustLabel}
          </span>
          <span className="text-gray-600">|</span>
          <span className="text-amber-300/80">
            {t('field.plate')} {hoveredCell.plate_id ?? '—'}
          </span>
        </>
      )}

      <span className="ml-auto flex items-center gap-1">
        <span className="text-gray-500">{t('field.zoom')} {zoom.toFixed(1)}x</span>
        {onResetView && <button type="button" onClick={onResetView}
          title={t('field.resetView')} aria-label={t('field.resetView')}
          className="inline-flex size-5 items-center justify-center rounded text-gray-500 hover:bg-space-surface hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
          <AtlasIcon name="undo" className="size-3" />
        </button>}
      </span>
    </div>
  )
}
