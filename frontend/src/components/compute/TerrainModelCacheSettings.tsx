import { useEffect, useRef } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useSettingsDrawerStore } from '../../stores/settingsDrawerStore'
import {
  clearTerrainModelCacheTier,
  readTerrainModelCacheTiers,
  type TerrainModelTier,
} from '../../viewers/packs/terrainModelCache'

const tiersKey = ['terrain-model-cache-tiers'] as const

function formatBytes(bytes: number, language: string) {
  const [unit, divisor] = bytes >= 1e9 ? ['gigabyte', 1e9] as const : bytes >= 1e6 ? ['megabyte', 1e6] as const
    : bytes >= 1e3 ? ['kilobyte', 1e3] as const : ['byte', 1] as const
  return new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 2 })
    .format(bytes / divisor)
}

/** Shared browser storage of the Terrain Diffusion web bundles, per tier. */
export default function TerrainModelCacheSettings({ card }: { card: string }) {
  const { t, i18n } = useTranslation('common')
  const queryClient = useQueryClient()
  const tiers = useQuery({ queryKey: tiersKey, queryFn: readTerrainModelCacheTiers, retry: false })
  const clear = useMutation({
    mutationFn: (tier: TerrainModelTier) => clearTerrainModelCacheTier(tier),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tiersKey })
      void queryClient.invalidateQueries({ queryKey: ['terrain-model-cache'] })
    },
  })
  const total = (tiers.data ?? []).reduce((sum, item) => sum + item.bytes, 0)
  const section = useSettingsDrawerStore((state) => state.section)
  const clearSection = useSettingsDrawerStore((state) => state.clearSection)
  const ref = useRef<HTMLElement>(null)
  // The refinement panel's manage button opens the drawer on this section.
  useEffect(() => {
    if (section !== 'models') return
    ref.current?.scrollIntoView({ block: 'start' })
    clearSection()
  }, [section, clearSection])
  return (
    <section ref={ref} id="models" className={card}>
      <div>
        <h2 className="text-base font-medium text-gray-100">{t('settings.models.title')}</h2>
        <p className="mt-0.5 text-xs text-gray-400">{t('settings.models.desc')}</p>
      </div>
      {tiers.isError ? (
        <p role="status" className="text-xs text-gray-400">{t('settings.models.unavailable')}</p>
      ) : (
        <div className="space-y-2">
          {(tiers.data ?? []).map(item => (
            <div key={item.tier} className="flex items-center gap-3 text-xs">
              <span className="w-24 shrink-0 text-gray-200">
                {t(`settings.models.tier.${item.tier}`)}
              </span>
              <span className="min-w-0 flex-1 tabular-nums text-gray-400">
                {item.bytes > 0 ? t('settings.models.cached', { size: formatBytes(item.bytes, i18n.language) })
                  : t('settings.models.empty')}
              </span>
              <button
                type="button"
                disabled={item.bytes === 0 || clear.isPending}
                onClick={() => {
                  if (window.confirm(t('settings.models.confirm', { tier: t(`settings.models.tier.${item.tier}`) }))) {
                    clear.mutate(item.tier)
                  }
                }}
                className="shrink-0 rounded border border-space-border px-2 py-1 text-gray-300 hover:border-red-400/60 hover:text-red-300 disabled:opacity-45"
              >
                {t('settings.models.clear')}
              </button>
            </div>
          ))}
          <p role="status" className="text-xs text-gray-400">
            {tiers.isPending ? t('settings.models.checking')
              : t('settings.models.total', { size: formatBytes(total, i18n.language) })}
          </p>
          {clear.isSuccess && <p role="status" className="text-xs text-green-300">{t('settings.models.cleared')}</p>}
          {clear.isError && <p role="alert" className="text-xs text-red-300">{t('settings.models.clearFailed')}</p>}
        </div>
      )}
    </section>
  )
}
