import type { useBrowserSchedule } from './useBrowserSchedule'
import { useTranslation } from 'react-i18next'
import type { BuildPlan } from '../../api/buildJobs'
import { stages, startIndex } from '../../projects/browserSchedule'

export function BrowserSchedule({ plan, settings, disabled, resume }: {
  plan?: BuildPlan | null; settings: ReturnType<typeof useBrowserSchedule>; disabled: boolean; resume?: boolean
}) {
  const { t } = useTranslation('worlds')
  const { mode, setMode, text, setText, invalid, options } = settings
  const first = plan ? startIndex(plan, options) : 0
  const choices = stages.filter(layer => !plan?.fork_layer || stages.indexOf(layer) >= stages.indexOf(plan.fork_layer))
  const label = (name: string) => t('layer.' + name)
  const field = 'rounded-lg border border-space-border bg-space-bg px-2 py-1 text-sm text-gray-200'
  return <div className="w-full space-y-1 text-sm" data-testid="browser-schedule">
    {plan?.temporary_seed != null && <p className="text-amber-200">{t('schedule.previous', { seed: plan.temporary_seed })}</p>}
    {plan && !invalid && !resume && <p className="text-space-muted" role="status">
      {first === stages.length ? t('schedule.fresh') : t('schedule.run', { layers: stages.slice(first).map(label).join(' · ') })}
    </p>}
    <details>
      <summary className="cursor-pointer text-neon-cyan">{t('schedule.title')}</summary>
      <fieldset disabled={disabled} className="mt-2 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2">{t('schedule.mode')}
          <select className={field} value={mode} disabled={options.seed != null}
            onChange={event => setMode(event.target.value)}>
            <option value="">{t('schedule.auto')}</option>
            <option value="force">{t(plan?.fork_layer ? 'schedule.forceBranch' : 'schedule.force')}</option>
            {choices.map(layer => <option key={layer} value={layer}>{t('schedule.from', { layer: label(layer) })}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">{t('schedule.seed')}
          <input inputMode="numeric" value={text} aria-invalid={invalid} className={field + ' w-36'}
            onChange={event => { setText(event.target.value); setMode('') }} placeholder={t('schedule.default')} />
        </label>
      </fieldset>
      <p className="mt-2 text-xs text-space-muted">{t('schedule.help')}</p>
    </details>
    {invalid && <p role="alert" className="text-amber-200">{t('schedule.invalid')}</p>}
  </div>
}
