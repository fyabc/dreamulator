import { useTranslation } from 'react-i18next'
import type { SettlementTier } from '../../api/settlements'
import { SETTLEMENT_TIER_ORDER } from '../../viewers/map/settlementLayer'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'

/** Layer-panel control replacing the opacity slider for the settlements layer. */
export default function SettlementTierSelect({ disabled = false }: { disabled?: boolean }) {
  const { t } = useTranslation('map')
  const minTier = useMapDisplaySettings((state) => state.settlementMinTier)
  const setMinTier = useMapDisplaySettings((state) => state.setSettlementMinTier)
  return (
    <select
      value={minTier}
      disabled={disabled}
      onChange={(event) => setMinTier(event.target.value as SettlementTier)}
      title={t('settlement.minTierHint')}
      aria-label={t('settlement.minTier')}
      className="min-w-0 flex-1 rounded border border-space-border bg-space-bg px-1 py-0.5 text-[11px] text-gray-200 outline-none focus:border-neon-cyan disabled:cursor-not-allowed disabled:opacity-50"
      data-testid="settlement-min-tier"
    >
      {SETTLEMENT_TIER_ORDER.map((tier) => (
        <option key={tier} value={tier}>
          {t(`settlement.tierLabel.${tier}`)}
        </option>
      ))}
    </select>
  )
}
