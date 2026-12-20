import { useTranslation } from 'react-i18next'
import { SETTLEMENT_FUNCTION_COLORS, SETTLEMENT_FUNCTION_ORDER } from '../../viewers/map/settlementLayer'

/** Compact legend for the settlement feature layer (shown in the status bar). */
export default function SettlementLegend({ inline = true, functions }: { inline?: boolean; functions?: readonly string[] }) {
  const { t } = useTranslation('map')
  const available = functions !== undefined
    ? SETTLEMENT_FUNCTION_ORDER.filter((key) => functions.includes(key))
    : SETTLEMENT_FUNCTION_ORDER
  if (available.length === 0) return null
  return (
    <span
      className={`${inline ? 'flex items-center gap-2 text-[10px] text-gray-400' : 'absolute right-3 top-3 z-30 flex flex-col gap-1 rounded border border-space-border bg-space-panel/80 px-2 py-1 text-[11px] text-gray-300 backdrop-blur-sm'}`}
      data-testid="settlement-legend"
    >
      {available.map((key) => (
        <span key={key} className="inline-flex items-center gap-1 whitespace-nowrap">
          <span
            aria-hidden="true"
            className="inline-block size-2 rounded-full border border-black/40"
            style={{ backgroundColor: SETTLEMENT_FUNCTION_COLORS[key] }}
          />
          {t(`settlement.functionLabel.${key}`)}
        </span>
      ))}
    </span>
  )
}
