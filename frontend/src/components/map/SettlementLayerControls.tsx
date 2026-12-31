import { useTranslation } from 'react-i18next'
import { useMemo, useState } from 'react'
import {
  findSettlements, settlementDisplayTier, settlementUrlKey, SETTLEMENT_TIER_ORDER,
  type SettlementRecord, type DisplayTier, type SitingWater,
} from '../../api/settlements'
import {
  SETTLEMENT_FUNCTION_COLORS,
  SETTLEMENT_FUNCTION_ORDER,
} from '../../viewers/map/settlementLayer'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'

/** Layer-panel controls for the settlements feature row. */
export default function SettlementLayerControls({ disabled = false, records, onLocate, water, waterChanged, sitingRivers }: {
  sitingRivers?: boolean
  water?: SitingWater
  waterChanged?: boolean
  disabled?: boolean
  records?: SettlementRecord[]
  onLocate?: (record: SettlementRecord) => void
}) {
  const [query, setQuery] = useState('')
  const results = useMemo(() => findSettlements(records ?? [], query), [records, query])
  function locate(record: SettlementRecord) {
    onLocate?.(record)
    setQuery('')
  }
  const { t } = useTranslation('map')
  const minTier = useMapDisplaySettings((state) => state.settlementMinTier)
  const setMinTier = useMapDisplaySettings((state) => state.setSettlementMinTier)
  const functions = useMapDisplaySettings((state) => state.settlementFunctions)
  const setFunction = useMapDisplaySettings((state) => state.setSettlementFunction)
  const showWater = useMapDisplaySettings(state => state.showSitingWater)
  const setWater = useMapDisplaySettings(state => state.setShowSitingWater)
  const labels = useMapDisplaySettings((state) => state.settlementLabels)
  const setLabels = useMapDisplaySettings((state) => state.setSettlementLabels)
  return (
    <div className="space-y-1.5" data-testid="settlement-layer-controls" data-tutorial-anchor="settlementControls">
      {(waterChanged || water?.stale) && <p role="status" className="text-xs text-amber-300">{t(water?.stale ? 'settlement.staleWater' : 'settlement.changedWater')}</p>}
      {water && <div className="text-xs">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" disabled={disabled} checked={showWater} onChange={event => setWater(event.target.checked)} data-testid="siting-water" />
          {t('settlement.waterMap')}
        </label>
        <div className="mt-1 text-space-muted">{t(water.revision ? 'settlement.nativeWater' : 'settlement.modelWater', { width: water.width, height: water.height, faces: water.frames ? '6×' : '' })}</div>
        {showWater && <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1">
          <span className="text-blue-400">■ {t('settlement.seaKey')}</span>
          <span className="text-cyan-300">■ {t(sitingRivers ? 'settlement.riverLakeKey' : 'settlement.lakeKey')}</span>
          {water.revision && <span className="text-amber-300">■ {t('settlement.basinKey')}</span>}
          <span className="basis-full text-space-muted">
            {t(sitingRivers ? 'settlement.riverHint' : 'settlement.maskHint')}
          </span>
        </div>}
      </div>}
      {onLocate && records && records.length > 0 && <div className="space-y-1">
        <input type="search" disabled={disabled} value={query} data-testid="settlement-search"
          className="w-full min-w-0 rounded border border-space-border bg-space-bg px-2 py-1 text-xs text-gray-200 focus:border-neon-cyan"
          placeholder={t('settlement.search')} aria-label={t('settlement.search')}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape' && query) {
              event.preventDefault()
              event.stopPropagation()
              setQuery('')
            }
            if (event.key === 'Enter' && results.length) {
              event.preventDefault()
              locate(results[0])
            }
          }} />
        {query.trim() && <div className="max-h-48 overflow-auto text-xs" data-testid="settlement-matches">
          {!results.length && <p role="status" className="text-space-muted">{t('settlement.noMatches')}</p>}
          {results.map(record => <button key={record.id} type="button" disabled={disabled}
            onClick={() => locate(record)}
            className="block min-h-11 w-full rounded px-1 py-1 text-left text-gray-200 [overflow-wrap:anywhere] hover:bg-space-surface hover:text-neon-cyan focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-neon-cyan lg:min-h-9">
            <span className="flex flex-wrap items-baseline justify-between gap-x-1">
              {record.name?.trim() && <span className="font-medium">{record.name}</span>}
              <span className="text-[11px] text-space-muted">{t(`settlement.tierLabel.${settlementDisplayTier(record.tier)}`)}</span>
            </span>
            <span className="block text-[11px] leading-4 text-space-muted">{settlementUrlKey(record.id)}</span>
          </button>)}
        </div>}
      </div>}
      <select
        value={minTier}
        disabled={disabled}
        onChange={(event) => setMinTier(event.target.value as DisplayTier)}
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
