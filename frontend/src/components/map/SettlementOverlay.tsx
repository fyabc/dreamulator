import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SettlementDocument, SettlementFunction } from '../../api/settlements'
import { settlementDisplayName } from '../../api/settlements'
import {
  projectSettlementMarkers,
  settlementLabelLimitForZoom,
  settlementLabelMarkers,
  settlementLabelRankForZoom,
  settlementMarkerSvgPoints,
  type ProjectedSettlementMarker,
} from '../../viewers/map/settlementLayer'

interface SettlementOverlayProps {
  document: SettlementDocument | null | undefined
  opacity: number
  zoom: number
  viewWidth: number
  viewHeight: number
  project: (lon: number, lat: number) => { x: number; y: number }
  selectedId: string | null
  hoveredId: string | null
  /** Minimum tier rank selected by the layer filter (1 = hamlet … 5 = metropolis). */
  minTierRank?: number
  /** Primary functions the layer filter allows; null means all. */
  functions?: readonly SettlementFunction[] | null
  labels?: boolean
}

export default function SettlementOverlay({
  document, opacity, zoom, viewWidth, viewHeight, project, selectedId, hoveredId, minTierRank = 1,
  functions = null, labels = false,
}: SettlementOverlayProps) {
  const { t } = useTranslation('map')
  const markers = useMemo(
    () => projectSettlementMarkers(document, zoom, project, viewWidth, viewHeight, selectedId, minTierRank, functions),
    [document, zoom, project, viewWidth, viewHeight, selectedId, minTierRank, functions],
  )
  const labelMarkers = useMemo(
    () => labels ? settlementLabelMarkers(markers, settlementLabelRankForZoom(zoom), selectedId,
      settlementLabelLimitForZoom(zoom)) : [],
    [labels, markers, zoom, selectedId],
  )
  if (!document || opacity <= 0 || markers.length === 0) return null
  return (
    <svg
      className="pointer-events-none absolute inset-0"
      width={viewWidth}
      height={viewHeight}
      style={{ zIndex: 11 }}
      aria-hidden="true"
    >
      {markers.map((marker: ProjectedSettlementMarker) => {
        const { record, x, y, radius, color } = marker
        const selected = record.id === selectedId
        const hovered = record.id === hoveredId
        return (
          <g key={record.id} opacity={opacity}>
            {(selected || hovered) && (
              <polygon
                points={settlementMarkerSvgPoints(record.tier, x, y, radius + 4)}
                fill="none"
                stroke="#ffffff"
                strokeWidth={1.6}
                strokeLinejoin="round"
                opacity={0.95}
              />
            )}
            <polygon
              points={settlementMarkerSvgPoints(record.tier, x, y, radius + 1.4)}
              fill="rgba(7,11,18,0.85)"
              stroke="rgba(7,11,18,0.85)"
              strokeWidth={1}
              strokeLinejoin="round"
            />
            <polygon
              points={settlementMarkerSvgPoints(record.tier, x, y, radius)}
              fill={color}
              stroke={selected ? '#ffffff' : 'rgba(7,11,18,0.9)'}
              strokeWidth={selected ? 1.2 : 0.7}
              strokeLinejoin="round"
            />
          </g>
        )
      })}
      {labelMarkers.map((marker) => {
        const { record, x, y, radius } = marker
        const text = settlementDisplayName(record, tier => t(`settlement.tierLabel.${tier}`))
        const estimatedWidth = text.length * 6.2
        const onLeft = x + radius + 5 + estimatedWidth > viewWidth - 2
        const selected = record.id === selectedId
        return (
          <text
            key={`label-${record.id}`}
            x={onLeft ? x - radius - 4 : x + radius + 4}
            y={y + 3.5}
            textAnchor={onLeft ? 'end' : 'start'}
            fontSize={10}
            fontWeight={selected ? 600 : 400}
            fill={selected ? '#ffffff' : '#e5e7eb'}
            stroke="rgba(7,11,18,0.85)"
            strokeWidth={2.5}
            strokeLinejoin="round"
            style={{ paintOrder: 'stroke' }}
            opacity={opacity}
          >
            {text}
          </text>
        )
      })}
    </svg>
  )
}
