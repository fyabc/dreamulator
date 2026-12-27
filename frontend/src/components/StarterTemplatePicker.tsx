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
      <select className="atlas-field truncate"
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
        {selected.material_section != null ? <div className="space-y-1 pt-2">
          <label className="flex flex-col gap-1 text-gray-200">
            {t('creation.starter.plateMethod')}
            <select className="atlas-field" value={templates.material ? 'material' : selected.plate_algorithm}
              onChange={event => templates.setMaterial(event.target.value === 'material')}>
              <option value={selected.plate_algorithm}>{t('creation.starter.fastPlates')}</option>
              <option value="material">{t('creation.starter.materialPlates')}</option>
            </select>
          </label>
          <p className="text-xs leading-5">{t(templates.material ? 'creation.starter.materialHint' : 'creation.starter.fastHint')}</p>
        </div> : <p className="text-xs">{t('creation.starter.defaults', {
          cells: selected.num_nodes.toLocaleString(i18n.language), algorithm: selected.plate_algorithm,
        })}</p>}
      </>}
    </div>
  </div>
}
