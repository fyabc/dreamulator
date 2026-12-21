import { useTranslation } from 'react-i18next'
import type { SettlementTier } from '../../api/settlements'
import {
  SETTLEMENT_FUNCTION_COLORS,
  SETTLEMENT_FUNCTION_ORDER,
  SETTLEMENT_TIER_ORDER,
} from '../../viewers/map/settlementLayer'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'

/** Layer-panel controls for the settlements feature row. */
export default function SettlementLayerControls({ disabled = false }: { disabled?: boolean }) {
  const { t } = useTranslation('map')
  const minTier = useMapDisplaySettings((state) => state.settlementMinTier)
  const setMinTier = useMapDisplaySettings((state) => state.setSettlementMinTier)
  const functions = useMapDisplaySettings((state) => state.settlementFunctions)
  const setFunction = useMapDisplaySettings((state) => state.setSettlementFunction)
  const labels = useMapDisplaySettings((state) => state.settlementLabels)
  const setLabels = useMapDisplaySettings((state) => state.setSettlementLabels)
  return (
    <div className="space-y-1.5" data-testid="settlement-layer-controls" data-tutorial-anchor="settlementControls">
      <select
        value={minTier}
        disabled={disabled}
        onChange={(event) => setMinTier(event.target.value as SettlementTier)}
        title={t('settlement.minTierHint')}
        aria-label={t('settlement.minTier')}
        className="w-full min-w-0 rounded border border-space-border bg-space-bg px-1 py-0.5 text-[11px] text-gray-200 outline-none focus:border-neon-cyan disabled:cursor-not-allowed disabled:opacity-50"
        data-testid="settlement-min-tier"
      >
        {SETTLEMENT_TIER_ORDER.map((tier) => (
          <option key={tier} value={tier}>
            {t(`settlement.tierLabel.${tier}`)}
          </option>
        ))}
      </select>
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('settlement.functions')}>
        {SETTLEMENT_FUNCTION_ORDER.map((fn) => {
          const active = functions.includes(fn)
          const label = t(`settlement.functionLabel.${fn}`)
          return (
            <button
              key={fn}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => setFunction(fn, !active)}
              title={t('settlement.functionFilterHint', { label })}
              data-testid={`settlement-function-${fn}`}
              className={`inline-flex items-center gap-1 rounded border px-1 py-0.5 text-[10px] leading-none transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                active
                  ? 'border-space-border bg-space-surface text-gray-200 hover:border-gray-500'
                  : 'border-transparent text-gray-600 hover:text-gray-400'
              }`}
            >
              <span
                aria-hidden="true"
                className="inline-block size-1.5 rounded-full"
                style={{ backgroundColor: SETTLEMENT_FUNCTION_COLORS[fn], opacity: active ? 1 : 0.35 }}
              />
              {label}
            </button>
          )
        })}
        <button
          type="button"
          disabled={disabled}
          aria-pressed={labels}
          onClick={() => setLabels(!labels)}
          title={t('settlement.labelsHint')}
          data-testid="settlement-labels-toggle"
          className={`rounded border px-1 py-0.5 text-[10px] leading-none transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            labels
              ? 'border-neon-cyan/60 bg-neon-cyan/10 text-neon-cyan'
              : 'border-space-border text-gray-400 hover:border-gray-500 hover:text-gray-200'
          }`}
        >
          {t('settlement.labels')}
        </button>
      </div>
    </div>
  )
}
