import { useTranslation } from 'react-i18next'
import type { useStarterTemplates } from '../projects/useStarterTemplates'
import { creationRules } from '../projects/worldCreation'

export default function StarterTemplatePicker({ templates }: { templates: ReturnType<typeof useStarterTemplates> }) {
  const { t, i18n } = useTranslation('worlds')
  const lang = i18n.language.startsWith('zh') ? 'zh' : 'en'
  const { options, selected, select, pending, retry } = templates
  if (pending) return <p role="status" className="text-sm text-gray-400">{t('creation.starter.loading')}</p>
  if (!options.length) return <div role="alert" className="text-sm text-amber-200">
    {t('creation.starter.unavailable')}{' '}
    <button type="button" onClick={() => void retry()} className="underline">{t('creation.starter.retry')}</button>
  </div>
  return <div className="min-w-0 space-y-1 text-sm">
    <label className="flex flex-col gap-1 text-gray-200">{t('creation.starter.template')}
      <select className="min-h-10 rounded border border-space-border bg-space-bg px-3 text-gray-100 focus-visible:outline-neon-cyan"
        value={selected?.id ?? ''} onChange={event => select(event.target.value)} aria-describedby="template-details">
        {!selected && <option disabled value="">{t('creation.starter.select')}</option>}
        {options.map(info => <option key={info.id} value={info.id}>
          {info.title[lang]} ({info.id}){info.id === creationRules.defaultTemplate ? t('creation.starter.default') : ''}
        </option>)}
      </select>
    </label>
    <div id="template-details" aria-live="polite" className="space-y-1 text-gray-400">
      {selected && <>
        <p>{selected.description[lang]}</p>
        <p className="text-xs">{t('creation.starter.defaults', {
          cells: selected.num_nodes.toLocaleString(i18n.language), algorithm: selected.plate_algorithm,
        })}</p>
      </>}
    </div>
  </div>
}
