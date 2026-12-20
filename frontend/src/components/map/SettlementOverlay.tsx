import { useMemo } from 'react'
import type { SettlementDocument } from '../../api/settlements'
import {
  projectSettlementMarkers,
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
}

export default function SettlementOverlay({
  document, opacity, zoom, viewWidth, viewHeight, project, selectedId, hoveredId, minTierRank = 1,
}: SettlementOverlayProps) {
  const markers = useMemo(
    () => projectSettlementMarkers(document, zoom, project, viewWidth, viewHeight, selectedId, minTierRank),
    [document, zoom, project, viewWidth, viewHeight, selectedId, minTierRank],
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
    </svg>
  )
}
