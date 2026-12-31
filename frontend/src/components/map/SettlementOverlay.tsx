import { settlementMarkerSvgPoints, type ProjectedSettlementMarker, type SettlementLabel } from '../../viewers/map/settlementLayer'

interface SettlementOverlayProps {
  markers: ProjectedSettlementMarker[]
  names: SettlementLabel[]
  opacity: number
  viewWidth: number
  viewHeight: number
  selectedId: string | null
  hoveredId: string | null
}

export default function SettlementOverlay({
  markers, names, opacity, viewWidth, viewHeight, selectedId, hoveredId,
}: SettlementOverlayProps) {
  if (opacity <= 0 || markers.length === 0) return null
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
      {names.map(({ marker: { record }, text, left, y, style }) => {
        const selected = record.id === selectedId
        return (
          <text
            key={`label-${record.id}`}
            x={left}
            y={y}
            dominantBaseline="central"
            data-tier={record.tier}
            textAnchor="start"
            fill={selected ? '#fff' : style.color}
            stroke="rgba(7,11,18,0.85)"
            strokeWidth={3}
            strokeLinejoin="round"
            style={{ paintOrder: 'stroke', font: style.font }}
            opacity={opacity}
          >
            {text}
          </text>
        )
      })}
    </svg>
  )
}
