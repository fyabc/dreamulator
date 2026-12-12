import { useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../components/AtlasIcon'
import { validTrialField, type EpsTrialValues, type TrialField } from '../eps/mapTrialParameters'

export function ClimateTrialSettings({ children, onReset, locked, fromDraft }: {
  children: ReactNode; onReset?: () => void; locked?: 'fast' | 'eps'; fromDraft?: boolean
}) {
  const { t } = useTranslation('playground')
  const groups = useRef<HTMLDivElement>(null)
  return <fieldset disabled={Boolean(locked)} className="atlas-parameter-text min-w-0 space-y-2.5 pt-0.5">
    <legend className="sr-only">{t('workspace.trialSettings')}</legend>
    <p className={locked ? 'text-amber-200' : 'text-gray-300'} role={locked ? 'status' : undefined}>
      {t(locked ? `workspace.settingsLocked.${locked}` : fromDraft ? 'workspace.formalDraftInUse' : 'workspace.trialParametersHelp')}
    </p>
    <div ref={groups} className="space-y-2.5">{children}</div>
    {onReset && !locked && <button type="button" onClick={() => {
      groups.current?.querySelector('summary')?.focus()
      onReset()
    }} className="atlas-tool-button atlas-lab-button">{t('workspace.resetTrialParameters')}</button>}
  </fieldset>
}

export function TrialSettingGroup({ name, children }: {
  name: 'model' | 'planet' | 'star' | 'orbit' | 'atmosphere'
  children: ReactNode
}) {
  const { t } = useTranslation('playground')
  return <details open className="group border-t border-space-border">
    <summary className="atlas-parameter-heading flex min-h-6 cursor-pointer list-none items-center gap-1.5 text-gray-100 hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan max-md:min-h-7">
      <AtlasIcon name="chevronDown" className="size-3 shrink-0 -rotate-90 group-open:rotate-0" />
      {t(`workspace.trialGroups.${name}`)}
    </summary>
    <div className="atlas-parameter-fields pt-1">{children}</div>
  </details>
}

export function TrialParameterFields<Key extends keyof EpsTrialValues>({ fields, values, baseline, onChange }: {
  fields: readonly TrialField<Key>[]
  values: Record<Key, number>
  baseline?: Record<Key, number>
  onChange: (key: Key, value: number) => void
}) {
  const { t } = useTranslation('playground')
  return <>{fields.map(field => {
    const { key, min, max } = field
    const value = values[key]
    const modified = baseline && value !== baseline[key]
    const label = key === 'axial_tilt_deg' ? t('params.tilt')
      : key === 'rotation_period_days' ? t('params.rotation') : t(`workspace.trialFields.${key}`)
    const help = t(`workspace.trialFieldHelp.${key}`, { defaultValue: '' })
    return <label key={key} className="flex items-center justify-between gap-2 font-medium text-gray-300">
      <span title={help || undefined} data-parameter-label-modified={modified || undefined}>{label}</span>
      <input type="number" required step="any" min={min} max={max}
        title={help || undefined}
        aria-invalid={!validTrialField(value, field)}
        data-parameter-modified={modified || undefined}
        value={Number.isFinite(value) ? value : ''}
        onChange={event => onChange(key, event.target.valueAsNumber)}
        className="atlas-workspace-control atlas-parameter-value w-24 shrink-0 rounded border border-space-border bg-space-surface px-2 text-right font-normal text-gray-200 aria-invalid:border-red-400 focus-visible:outline focus-visible:outline-neon-cyan disabled:bg-space-bg disabled:text-gray-400" />
    </label>
  })}</>
}
