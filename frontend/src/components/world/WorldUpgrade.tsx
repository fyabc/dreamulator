import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api/client'
import { creationParameters, parameterTextKey } from '../../api/parameterRegistry'
import { isCreationWorldId, suggestCreationId } from '../../projects/worldCreation'
import { projectsKey, worldOverviewPath } from '../../projects/projectStore'
import type { UpgradeOption, UpgradeReport } from '../../projects/worldUpgrade'

type Scope = { world: string; branch: string | null; published: boolean }
const control = 'rounded border border-space-border bg-space-bg px-3 py-2 text-gray-100'

export default function WorldUpgrade(scope: Scope) {
  const { t } = useTranslation('worlds')
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="atlas-tool-button text-sm" onClick={() => setOpen(true)}>{t('upgrade.open')}</button>
    {open && <Comparison {...scope} close={() => setOpen(false)} />}
  </>
}

function Comparison({ world, branch, published, close }: Scope & { close: () => void }) {
  const { t, i18n } = useTranslation('worlds')
  const dialog = useRef<HTMLDialogElement>(null)
  const [template, select] = useState('')
  const [options, choose] = useState<UpgradeOption[]>([])
  const [name, rename] = useState(suggestCreationId(world, 'world').slice(0, 41) + '-trial')
  const navigate = useNavigate()
  const client = useQueryClient()
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  const templates = useQuery({ queryKey: ['starter-templates'], queryFn: api.listTemplates })
  const comparison = useQuery({
    queryKey: ['upgrade', world, branch, template], enabled: !!template, retry: false,
    queryFn: ({ signal }) => api.checkUpgrade(world, branch, template, signal),
    gcTime: 0, refetchOnWindowFocus: false,
  })
  const report = comparison.data
  const copy = useMutation({
    mutationFn: () => api.createUpgradeCopy(world, branch, { name, template, options, revision: report!.revision }, report!),
    onSuccess: async ({ id }) => {
      await Promise.all([client.invalidateQueries({ queryKey: projectsKey }), client.invalidateQueries({ queryKey: ['worlds'] })])
      close()
      navigate(worldOverviewPath(id))
    },
  })
  const copyable = !published && !!report?.options.length
  const valid = isCreationWorldId(name) && name !== world
  const error = copy.error?.name === 'ConstraintError' || copy.error?.message === 'exists' ? 'exists'
    : copy.error?.message === 'stale' ? 'stale' : copy.error?.message === 'busy' ? 'busy' : 'failed'

  return <dialog ref={dialog} aria-labelledby="upgrade-title" onCancel={e => { e.preventDefault(); if (!copy.isPending) close() }}
    className="m-auto max-h-[90dvh] w-[min(42rem,94vw)] overflow-y-auto rounded-xl border border-space-border bg-space-panel p-0 text-sm text-gray-200 backdrop:bg-black/60">
    <div className="space-y-4 p-4 sm:p-6">
      <header>
        <h2 id="upgrade-title" className="text-xl font-semibold text-gray-100">{t('upgrade.open')}</h2>
        <p className="mt-1 break-all text-neon-cyan">{world}{branch && ' · ' + branch}</p>
      </header>
      <p className="leading-relaxed text-gray-300">{t('upgrade.intro')}</p>
      <label className="flex flex-wrap items-center gap-3">{t('upgrade.template')}
        <select className={control + ' min-w-0 flex-1'} value={template} disabled={copy.isPending}
          onChange={e => { select(e.target.value); choose([]); copy.reset() }}>
          <option value="">{t('upgrade.pick')}</option>
          {templates.data?.map(item => <option key={item.id} value={item.id}>
            {item.title[i18n.language.startsWith('zh') ? 'zh' : 'en']} ({item.id})
          </option>)}
        </select>
      </label>
      {comparison.isFetching && <p role="status">{t('upgrade.loading')}</p>}
      {(templates.isError || comparison.isError) && <p role="alert" className="text-red-300">{t('upgrade.failed')}</p>}
      {report && <Report report={report} />}
      {(published || report?.protected) && <p className="text-gray-400">{t('upgrade.readOnly')}</p>}
      {copyable && <fieldset className="space-y-3 border-t border-space-border pt-4" disabled={copy.isPending}>
        <h3 className="font-semibold">{t('upgrade.trial')}</h3>
        {report.options.map(key => <label key={key} className="flex cursor-pointer items-start gap-3">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={options.includes(key)}
            onChange={e => { choose(e.target.checked ? [...options, key] : options.filter(x => x !== key)); copy.reset() }} />
          <span>{t(`upgrade.actions.${key}`)}</span>
        </label>)}
        {options.length > 0 && <>
          <label className="flex flex-wrap items-center gap-3">{t('upgrade.name')}
            <input className={control + ' min-w-0 flex-1'} value={name} onChange={e => { rename(e.target.value); copy.reset() }} />
          </label>
          {!valid && <p role="alert" className="text-red-300">{t('upgrade.invalid')}</p>}
          <p className="text-xs leading-relaxed text-gray-400">{t('upgrade.copyHint')}</p>
        </>}
      </fieldset>}
      {copy.isError && <p role="alert" className="text-red-300">{t(`upgrade.${error}`)}</p>}
    </div>
    <footer className="sticky bottom-0 flex justify-end gap-3 border-t border-space-border bg-space-panel px-4 py-3">
      <button className="atlas-tool-button" disabled={copy.isPending} onClick={close}>{t('upgrade.close')}</button>
      {copyable && <button className="atlas-primary disabled:opacity-50" disabled={!valid || !options.length || copy.isPending}
        onClick={() => copy.mutate()}>{t('upgrade.create')}</button>}
    </footer>
  </dialog>
}

function Report({ report }: { report: UpgradeReport }) {
  const { t, i18n } = useTranslation('worlds')
  const { t: label } = useTranslation('map')
  const { current, target, missing, plates } = report
  const format = (value: number | null | undefined) => value == null ? t('upgrade.absent') : String(value)
  const value = (key: string, n?: number) => {
    if (n == null) return format(n)
    const unit = creationParameters.find(item => item.id === key)?.unit
    if (unit === 'deg') return n + '°'
    if (unit === 'day') return n + ' ' + t('creation.planet.days')
    return unit ? n + ' ' + unit : String(n)
  }
  const row = (title: string, before: string, after: string) =>
    <tr key={title} className="border-t border-space-border">
      <th className="py-2 pe-1 text-start font-normal text-gray-400">{title}</th>
      <td className={before !== after ? 'text-neon-cyan' : ''}>{before}</td><td>{after}</td>
    </tr>
  const fields = [...new Set([...Object.keys(current.values), ...Object.keys(target.values)])]
    .filter(key => current.values[key] !== target.values[key])
  const heading = <thead><tr>
    {['field', 'current', 'target'].map(key => <th key={key} className="pb-2 text-start">{t(`upgrade.${key}`)}</th>)}
  </tr></thead>
  const observer = current.observer === 'planet' ? Object.keys(missing).length ? 'missing' : 'set' : current.observer
  return <>
    <table className="w-full table-fixed break-words text-xs sm:text-sm">
      {heading}
      <tbody>
        {row(t('upgrade.planet'), current.planet ?? '—', target.planet ?? '—')}
        {row(t('upgrade.algorithm'), current.imported ? t('upgrade.fromImage') : current.algorithm, target.algorithm)}
        {row(t('upgrade.cells'), current.cells.toLocaleString(i18n.language), target.cells.toLocaleString(i18n.language))}
        {Object.keys(target.orientation).map(key => row(t(`upgrade.${key}`),
          current.orientation[key] == null && current.observer !== 'planet' ? '—' : format(current.orientation[key]),
          format(target.orientation[key])))}
      </tbody>
    </table>
    <div className="space-y-2 rounded-lg bg-space-bg p-3 text-xs leading-relaxed text-gray-300 sm:text-sm">
      <p>{t(`upgrade.plates.${plates}`)}</p>
      <p>{t(`upgrade.observer.${observer}`)}</p>
      {!current.explicit && !current.imported && <p>{t('upgrade.default')}</p>}
    </div>
    {fields.length > 0 && <details>
      <summary className="cursor-pointer py-1 text-gray-300">{t('upgrade.caption', { total: fields.length })}</summary>
      <table className="mt-3 w-full table-fixed break-words text-xs sm:text-sm">
        {heading}
        <tbody>
          {fields.map(key => row(label(parameterTextKey(key, 'label')), value(key, current.values[key]), value(key, target.values[key])))}
        </tbody>
      </table>
    </details>}
  </>
}
