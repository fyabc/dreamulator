import { AdoptionNotice } from '../world/AdoptionNotice'
import { surfaceKeys } from '../../eps/surfaceSettings'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { api } from '../../api/client'
import { buildPlanKey } from '../../api/buildJobs'
import { isStaticMode } from '../../api/mode'
import { isWorldBranchName } from '../../api/worldBranches'
import type { TFunction } from 'i18next'
import type { BuildJob } from '../../api/buildJobs'
import type { EpsTrialValues } from '../../eps/mapTrialParameters'
import { useBuildJob } from '../world/useBuildJob'
import { ParameterDifferences } from '../world/ParameterDifferences'
import type { ParameterDifference } from '../world/worldParameterWorkspace'

type AdoptionInputs = Partial<Omit<EpsTrialValues, 'co2Ppm'>> & { co2Ppm?: number | null }

/** Compare the completed run with the target branch's formal climate inputs. */
function trialParameterDifferences(
  run: AdoptionInputs | null | undefined,
  defaults: AdoptionInputs | null | undefined,
  t: TFunction<'playground'>,
): ParameterDifference[] {
  if (!run || !defaults) return []
  return (Object.keys(defaults) as (keyof EpsTrialValues)[]).flatMap(key => {
    const before = defaults[key]
    const after = run[key]
    if (before === undefined || after === undefined || before === after) return []
    // Round-tripping pressure through atm and hPa can introduce floating-point noise.
    if (key === 'seaLevelPressureHpa' && before !== null && after !== null &&
      Math.abs(before - after) <= Number.EPSILON * 32 * Math.abs(before)) return []
    const label = t(key === 'axial_tilt_deg' ? 'params.tilt'
      : key === 'rotation_period_days' ? 'params.rotation' : `workspace.trialFields.${key}`)
    return [{ key, before, after, label }]
  })
}

export function ClimateAdoption({ world, branch, available, year, parameters, baseline, save, onAdopted, onShow, showLabel, onSavingChange,
  beforeActions, afterActions, mixture, worldMixture }: {
  mixture?: Record<string, number>
  worldMixture?: Record<string, number>
  world: string
  branch: string | null
  available: boolean
  year?: number | null
  parameters?: AdoptionInputs | null
  baseline?: AdoptionInputs | null
  save: (newBranch: string | undefined, saveParameters: boolean) => Promise<BuildJob>
  onAdopted: () => void
  onShow?: () => void
  showLabel?: string
  onSavingChange?: (saving: boolean) => void
  beforeActions?: ReactNode
  afterActions?: ReactNode
}) {
  const { t } = useTranslation('playground')
  const { t: worldText } = useTranslation('worlds')
  const location = useLocation()
  const dialog = useRef<HTMLDialogElement>(null)
  const dialogId = useId()
  const [open, setOpen] = useState(false)
  const [saveAs, setSaveAs] = useState(false)
  const [saveParameters, setSaveParameters] = useState(true)
  const [branchName, setBranchName] = useState('')
  const [submittedYear, setSubmittedYear] = useState<number | null>(null)
  const [saved, setSaved] = useState<{ year: number | null; branch: string | null } | null>(null)
  const browser = isStaticMode()
  const plan = useQuery({
    queryKey: buildPlanKey(world, branch), queryFn: () => api.getBuildPlan(world, branch),
    enabled: !browser && (available || open), staleTime: 10_000, retry: false,
  }).data
  const canWriteHere = !plan || (!plan.read_only && plan.layers.some(layer => layer.name === 'climate'))
  const newBranch = saveAs || !canWriteHere
  const operations = plan?.build_origin?.protected_operations
  const noBranch = operations?.includes('branch')
  const protection = operations?.includes('lab') ? worldText('build.writeProtection.lab')
    : !canWriteHere && noBranch ? worldText('build.writeProtection.branch') : null
  const name = branchName.trim()
  const validName = isWorldBranchName(name)
  const changes = trialParameterDifferences(parameters, baseline, t)
  if (mixture && worldMixture) {
    for (const gas of new Set([...Object.keys(mixture), ...Object.keys(worldMixture)])) {
      if (gas === 'CO2') continue
      const before = worldMixture[gas] ?? 0
      const after = mixture[gas] ?? 0
      if (Math.abs(before - after) > 1e-12) {
        changes.push({ key: 'gas-' + gas, before: before * 100, after: after * 100, label: gas + ' (%)' })
      }
    }
  }
  const upstream = changes.filter(({ key, after }) => key !== 'rotation_period_days' && !surfaceKeys.some(field => field === key) &&
    !(key === 'axial_tilt_deg' && after !== null && after <= 180))
  const supported = upstream.length === 0
  const includeTrialParameters = changes.length > 0 && supported && saveParameters
  const maySubmitChanges = !changes.length || includeTrialParameters
  const tracker = useBuildJob(world, branch, { startLayer: 'climate' }, {
    enabled: !browser,
    startJob: async () => {
      setSubmittedYear(year ?? null)
      return save(newBranch ? name : undefined, includeTrialParameters)
    },
    onFinished: (job, { startedHere }) => {
      if (startedHere && job?.state === 'succeeded') {
        setSaved({ year: submittedYear, branch: job.branch })
        if (job.branch === branch) onAdopted()
      }
    },
  })
  const adopt = tracker.start
  const isAdoption = Boolean(adopt.data && adopt.data.id === tracker.job?.id)
  const saving = adopt.isPending || Boolean(adopt.data && !tracker.terminal && !tracker.lost)
  useEffect(() => {
    onSavingChange?.(saving)
    return () => onSavingChange?.(false)
  }, [onSavingChange, saving])
  const blocker = browser ? 'apiOnly' : !available ? (year === undefined ? 'trial_not_finished' : 'firstYear') : null
  const target = branch ?? t('common:context.base')
  const label = t('climateAdoption.label')
  const button = 'atlas-tool-button atlas-lab-button'
  const error = adopt.error?.message || (isAdoption && tracker.job?.state === 'failed'
    ? tracker.job.result?.errors[0] || tracker.job.error || 'eps_publish_failed' : null)
    || (adopt.data && tracker.lost ? 'trial_source_changed' : null)
  const knownError = error && ['eps_window_changed', 'eps_archive_size', 'trial_busy', 'trial_source_changed',
    'eps_publish_failed', 'reference_anchor', 'eps_raster_unavailable', 'eps_raster_mismatch',
    'eps_mesh_mismatch', 'branch_exists', 'trial_branch_exists', 'trial_parameters_changed', 'trial_publish_failed',
    'trial_primary_required', 'trial_read_only', 'trial_not_finished', 'trial_surface_missing'].includes(error)
  const message = error === 'climate_downstream_failed'
    ? <AdoptionNotice world={world} branch={tracker.job?.branch ?? null} />
    : error && (knownError ? t(`climateAdoption.${error}`) : t('climateAdoption.failed', { reason: error }))
  const savedBranch = saved?.branch && saved.branch !== branch ? saved.branch : null
  const savedSearch = new URLSearchParams(location.search)
  if (savedBranch) {
    savedSearch.set('branch', savedBranch)
    savedSearch.set('result', 'official')
    for (const key of ['trialEngine', 'trial', 'climateResult', 'draft']) savedSearch.delete(key)
  }
  return <div className="space-y-1.5">
    <div className="flex flex-wrap items-center gap-1.5">
      {beforeActions}
      {onShow && <button type="button" className={button} onClick={onShow}>{showLabel ?? t('epsPreview.runBar.show')}</button>}
      <button type="button" className={button} disabled={!!protection || !!blocker || saving || tracker.active}
        title={protection ?? (blocker ? t(`climateAdoption.${blocker}`) : label)} aria-haspopup="dialog"
        onClick={() => {
          adopt.reset()
          setSaved(null)
          setSaveAs(!canWriteHere)
          setSaveParameters(true)
          setOpen(true)
          dialog.current?.showModal()
        }}>
        {saving ? t('climateAdoption.saving') : label}
      </button>
      {afterActions}
    </div>
    {available && protection && <p role="status" className="text-amber-200">{protection}</p>}
    {available && blocker && <p className="text-gray-400">{t(`climateAdoption.${blocker}`)}</p>}
    {createPortal(<dialog ref={dialog} aria-labelledby={dialogId} onClose={() => setOpen(false)}
      onCancel={event => { if (adopt.isPending) event.preventDefault() }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-lg border border-space-border bg-space-panel p-4 text-slate-100 shadow-xl backdrop:bg-black/60">
      <h2 id={dialogId} className="text-sm font-semibold">{label}</h2>
      <form className="mt-3 space-y-3 text-xs" onSubmit={event => {
        event.preventDefault()
        event.stopPropagation()
        if (protection || (newBranch && noBranch) || saving || blocker || tracker.active || !maySubmitChanges || (newBranch && !validName)) return
        adopt.mutate(undefined, { onSuccess: () => dialog.current?.close() })
      }}>
        <p className="text-slate-300">{year == null ? t('climateAdoption.confirmFast') : t('climateAdoption.confirm', { year })}</p>
        <fieldset className="grid gap-2" disabled={adopt.isPending}>
          <legend className="sr-only">{t('climateAdoption.destination')}</legend>
          <label className="flex items-center gap-2 has-[:disabled]:text-slate-400">
            <input type="radio" name={dialogId} checked={!newBranch} disabled={!canWriteHere}
              onChange={() => setSaveAs(false)} />
            {t('climateAdoption.apply')} · {target}
          </label>
          {!canWriteHere && <p className="text-slate-400">{t('climateAdoption.inherited')}</p>}
          <label className="flex items-center gap-2">
            <input type="radio" name={dialogId} checked={newBranch} disabled={noBranch} onChange={() => setSaveAs(true)} />
            {t('climateAdoption.saveAs')}
          </label>
          {noBranch && <p className="text-amber-200">{worldText('build.writeProtection.branch')}</p>}
          {newBranch && <label className="grid gap-1">
            {t('common:context.branchName')}
            <input value={branchName} onChange={event => setBranchName(event.target.value)}
              required maxLength={64} autoComplete="off" data-tutorial-anchor={year === undefined ? 'trialBranch' : undefined}
              className="atlas-workspace-control w-full rounded border border-space-border bg-space-bg px-2 text-slate-100" />
            {name && !validName && <span className="text-amber-200">{t('common:context.branchNameHelp')}</span>}
          </label>}
        </fieldset>
        {changes.length > 0 && <section className="space-y-1.5">
          <h3 className="font-medium text-slate-200">{t('climateAdoption.parameterChanges')}</h3>
          <div className="max-h-[28vh] overflow-auto">
            <ParameterDifferences changes={changes} blockingKeys={upstream.map(item => item.key)} />
          </div>
          {supported ? <label className="flex items-center gap-2">
            <input type="checkbox" checked={saveParameters} disabled={adopt.isPending}
              onChange={event => setSaveParameters(event.target.checked)} />
            {t('climateAdoption.saveParameters')}
          </label> : <p className="text-orange-400">{t('climateAdoption.unsupportedParameters', {
            fields: upstream.map(item => item.label).join(t('map:buildPlan.listSeparator')),
          })}</p>}
        </section>}
        {message && open && <p role="alert" className="break-words text-red-200">{message}</p>}
        <div className="flex justify-end gap-1.5">
          <button type="button" className={button} disabled={adopt.isPending}
            onClick={() => dialog.current?.close()}>{t('common:action.cancel')}</button>
          <button type="submit" className={`${button} text-neon-cyan`}
            disabled={!!protection || (newBranch && noBranch) || saving || !!blocker || tracker.active || !maySubmitChanges || (newBranch && !validName)}>
            {adopt.isPending ? t('climateAdoption.saving') : t('common:action.save')}
          </button>
        </div>
      </form>
    </dialog>, document.body)}
    {message && !open && <p role="alert" className="break-words text-red-200">{message}</p>}
    {saved && <p role="status" className="text-green-300">
      {t(saved.year === null ? 'climateAdoption.savedFast' : 'climateAdoption.saved',
        { branch: saved.branch ?? t('common:context.base'), year: saved.year })}
      {savedBranch && <> <Link to={{ pathname: location.pathname, search: savedSearch.toString() }}
        target="_blank" rel="noopener" className="text-neon-cyan underline underline-offset-2">
        {t('climateAdoption.openBranch')}
      </Link></>}
    </p>}
  </div>
}
