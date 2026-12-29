import { surfaceKeys } from '../eps/surfaceSettings'
import { useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { PlanetEditorLink, WorldParameterSection } from '../components/world/worldParameterWorkspace'
import { trialTransfer, type trialBaseline } from './trialParameterSync'
import AtlasIcon from '../components/AtlasIcon'
import HoverHelp from '../components/HoverHelp'
import { validTrialField, type EpsTrialValues, type TrialField, type TrialOverrides } from '../eps/mapTrialParameters'

export function ClimateTrialSettings({ children, onReset, locked }: {
  children: ReactNode; onReset?: () => void; locked?: 'fast' | 'eps'
}) {
  const { t } = useTranslation('playground')
  const groups = useRef<HTMLDivElement>(null)
  return <fieldset disabled={Boolean(locked)} className="atlas-parameter-text min-w-0 space-y-2.5 pt-0.5">
    <legend className="sr-only">{t('workspace.trialSettings')}</legend>
    <p className={locked ? 'text-amber-200' : 'text-gray-300'} role={locked ? 'status' : undefined}>
      {t(locked ? `workspace.settingsLocked.${locked}` : 'workspace.trialParametersHelp')}
    </p>
    <div ref={groups} className="space-y-2.5">{children}</div>
    {onReset && !locked && <button type="button" onClick={() => {
      groups.current?.querySelector('summary')?.focus()
      onReset()
    }} className="atlas-tool-button atlas-lab-button">{t('workspace.resetTrialParameters')}</button>}
  </fieldset>
}

export function TrialSettingGroup({ name, children }: {
  name: 'model' | 'planet' | 'star' | 'orbit' | 'atmosphere' | 'surface' | 'advancedSurface'
  children: ReactNode
}) {
  const { t } = useTranslation('playground')
  return <details open={name !== 'advancedSurface'} className="group border-t border-space-border">
    <summary className="atlas-parameter-heading flex min-h-6 cursor-pointer list-none items-center gap-1.5 text-gray-100 hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan max-md:min-h-7">
      <AtlasIcon name="chevronDown" className="size-3 shrink-0 -rotate-90 group-open:rotate-0" />
      {t(`workspace.trialGroups.${name}`)}
    </summary>
    <div className="atlas-parameter-fields pt-1">{children}</div>
  </details>
}

interface TrialFieldSync {
  editor: PlanetEditorLink | null
  overrides: TrialOverrides
  gasOverrides?: Record<string, number>
  invalidSurface?: boolean
  invalidMix?: boolean
  resetMix?: () => void
  baseline: ReturnType<typeof trialBaseline>
  change: (key: keyof TrialOverrides, value: number) => void
  reset: (keys: readonly (keyof TrialOverrides)[]) => void
  show?: (section: WorldParameterSection) => void
}

export function TrialParameterFields<Key extends keyof EpsTrialValues>({ fields, values, defaults, sync }: {
  fields: readonly TrialField<Key>[]
  values: Record<Key, number>
  defaults?: Record<Key, number>
  sync?: TrialFieldSync
}) {
  const { t } = useTranslation('playground')
  const air = fields.some(field => field.key === 'co2Ppm')
  const surface = fields.some(field => surfaceKeys.some(key => key === field.key))
  const extra = air && sync?.gasOverrides
  const transfer = sync && trialTransfer(sync.editor, fields, sync.overrides, air ? sync.gasOverrides : undefined)
  const groupOverrides = fields.filter(field => sync?.overrides[field.key] !== undefined)
  return <>{fields.map(field => {
    const { key, min, max } = field
    const value = values[key]
    const modified = sync?.overrides[key] !== undefined
    const linked = sync?.baseline.values[key] !== undefined
    const draft = sync?.baseline.drafts.has(key)
    const base = linked ? sync?.baseline.values[key] : defaults?.[key]
    const source = draft ? 'draft' : linked ? 'world' : 'model'
    const status = modified ? linked ? 'override' : 'trialOnly' : draft ? 'draft' : 'world'
    const label = key === 'axial_tilt_deg' ? t('params.tilt')
      : key === 'rotation_period_days' ? t('params.rotation') : t(`workspace.trialFields.${key}`)
    const help = t(`workspace.trialFieldHelp.${key}`, { defaultValue: '' })
    return <div key={key} data-trial-parameter={key} data-trial-only={status === 'trialOnly' || undefined}>
      <label className="flex items-center justify-between gap-2 font-medium text-gray-300">
        <span title={help || undefined} data-parameter-label-modified={modified || undefined}>{surface
          ? <HoverHelp textTrigger above="auto" label={label}>{help}</HoverHelp> : label}</span>
        <input type="number" required step="any" min={min} max={max}
          title={help || undefined}
          aria-invalid={!validTrialField(value, field)}
          data-parameter-modified={modified || undefined}
          value={Number.isFinite(value) ? value : ''}
          onChange={event => sync?.change(key, event.target.valueAsNumber)}
          className="atlas-workspace-control atlas-parameter-value w-24 shrink-0 rounded border border-space-border bg-space-surface px-2 text-right font-normal text-gray-200 aria-invalid:border-red-400 focus-visible:outline focus-visible:outline-neon-cyan disabled:bg-space-bg disabled:text-gray-400" />
      </label>
      {sync && (linked || modified) && <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs leading-5">
        <span className={status === 'trialOnly' ? 'text-orange-400' : modified ? 'text-amber-200' : draft ? 'text-neon-cyan' : 'text-space-muted'}>
          <HoverHelp textTrigger above="auto" label={t(`workspace.sync.${status}`)}>
            {t(`workspace.syncHelp.${status}`)}
          </HoverHelp>
          {modified && <> · {t(`workspace.sync.${source}`)}</>}
          {modified && <span className="ml-1 font-mono" title={base?.toString()}>
            {base == null ? '—' : Number(base.toPrecision(7))}
          </span>}
        </span>
        {modified && <button type="button" className="min-h-6 text-neon-cyan hover:underline"
          aria-label={t('workspace.sync.restoreField', { label })} onClick={() => sync.reset([key])}>
          {t(linked ? 'workspace.sync.follow' : 'workspace.sync.reset')}
        </button>}
      </div>}
    </div>
  })}
    {extra && <p className="text-amber-200">{t('map:atmosphere.mixed')}</p>}
    {sync && (transfer || extra || groupOverrides.length > 1) && <div className="flex flex-wrap items-center justify-end gap-2 py-1">
      {(extra || groupOverrides.length > 1) && <button type="button" className="atlas-tool-button atlas-lab-button"
        onClick={() => { sync.reset(groupOverrides.map(field => field.key)); if (air) sync.resetMix?.() }}>{t('workspace.sync.resetGroup')}</button>}
      {transfer && <button type="button" className="atlas-tool-button atlas-lab-button text-neon-cyan"
        disabled={!transfer.valid || !sync.editor?.apply || (air && sync.invalidMix) || (surface && sync.invalidSurface)} onClick={() => {
          if (!sync.editor?.apply || !transfer.valid) return
          sync.editor.apply(transfer.changes)
          sync.reset(transfer.keys)
          if (air) sync.resetMix?.()
          sync.show?.(transfer.section)
        }}>{t('workspace.sync.apply', { count: Object.keys(transfer.changes).length })}</button>}
    </div>}
  </>
}
