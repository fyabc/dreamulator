import { useTranslation } from 'react-i18next'
import type { NamingRegion } from '../../api/settlements'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'
import { traitColors, traditionColors } from '../../viewers/map/namingRegions'

export default function NamingLegend({ inline, regions }: { inline: boolean; regions?: NamingRegion[] }) {
  const { t } = useTranslation('map')
  const view = useMapDisplaySettings(s => s.namingView)
  if (!regions?.length) return null
  const keys = [...new Set(regions.map(region => region.tradition))]
  const traits = [...new Set(regions.map(r => r.origin_trait).filter(x => x != null))]
  const swatches = view === 'trait' && traits.length
    ? traits.map(key => ({ key, color: traitColors[key], label: t(`settlement.traits.${key}`) }))
    : keys.map(key => ({ key, color: traditionColors[key], label: t(`settlement.traditions.${key}`) }))
  return <span data-testid="naming-legend" title={t('settlement.regionHint')}
    className={inline ? 'flex flex-wrap items-center gap-2 text-[10px] text-gray-300' :
      'absolute bottom-3 right-3 z-30 grid grid-cols-2 gap-x-3 gap-y-1 rounded border border-space-border bg-space-panel/90 px-2 py-1 text-[11px] text-gray-200'}>
    {view === 'origin' ? <span className="col-span-2">{t('settlement.originCount', {
      origins: new Set(regions.map(r => r.origin_id)).size, local: regions.length,
    })}</span> : swatches.map(({ key, color, label }) => <span key={key} className="inline-flex items-center gap-1 whitespace-nowrap">
      <span aria-hidden className="size-2 rounded-sm" style={{ backgroundColor: 'rgb(' + color.join(',') + ')' }} />
      {label}
    </span>)}
  </span>
}
