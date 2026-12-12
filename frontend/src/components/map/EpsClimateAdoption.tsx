import { useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { api } from '../../api/client'
import { buildPlanKey } from '../../api/buildJobs'
import { isStaticMode } from '../../api/mode'
import { isWorldBranchName } from '../../api/worldBranches'
import { epsTrialDefaults, type EpsTrialValues } from '../../eps/mapTrialParameters'
import type { EpsMapEnvironment } from '../../eps/mapSurface'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { useBuildJob } from '../world/useBuildJob'
import { ParameterDifferences } from '../world/ParameterDifferences'

export function EpsClimateAdoption({ world, planet, branch, trial, environment, onAdopted, onShow }: {
  world: string
  planet: string
  branch: string | null
  trial: OurEpsDemo
  environment?: EpsMapEnvironment | null
  onAdopted: () => void
  onShow?: () => void
}) {
  const { t } = useTranslation('playground')
  const location = useLocation()
  const dialog = useRef<HTMLDialogElement>(null)
  const dialogId = useId()
  const [open, setOpen] = useState(false)
  const [saveAs, setSaveAs] = useState(false)
  const [saveParameters, setSaveParameters] = useState(true)
  const [branchName, setBranchName] = useState('')
  const [submittedYear, setSubmittedYear] = useState<number | null>(null)
  const [saved, setSaved] = useState<{ year: number; branch: string | null } | null>(null)
  const browser = isStaticMode()
  const year = trial.archiveYear
  const available = year !== null && (trial.status === 'running' || trial.status === 'paused')
  const plan = useQuery({
    queryKey: buildPlanKey(world, branch), queryFn: () => api.getBuildPlan(world, branch),
    enabled: !browser && available, staleTime: 10_000, retry: false,
  }).data
  const canWriteHere = !plan || (!plan.read_only && plan.layers.some(layer => layer.name === 'climate'))
  const newBranch = saveAs || !canWriteHere
  const name = branchName.trim()
  const validName = isWorldBranchName(name)
  const run = trial.runEnvironment && epsTrialDefaults(trial.runEnvironment)
  const defaults = environment && epsTrialDefaults(environment)
  const changes = run && defaults ? (Object.keys(defaults) as (keyof EpsTrialValues)[])
    .filter(key => run[key] !== defaults[key])
    .map(key => ({ key, before: defaults[key], after: run[key],
      label: t(key === 'axial_tilt_deg' ? 'params.tilt'
        : key === 'rotation_period_days' ? 'params.rotation' : `workspace.trialFields.${key}`) })) : []
  const supported = changes.every(({ key, after }) => key === 'rotation_period_days' ||
    (key === 'axial_tilt_deg' && after <= 90))
  const includeTrialParameters = changes.length > 0 && supported && saveParameters
  const maySubmitChanges = !changes.length || includeTrialParameters
  const tracker = useBuildJob(world, branch, { startLayer: 'climate' }, {
    enabled: !browser,
    startJob: async () => {
      if (year === null) throw new Error('eps_window_changed')
      setSubmittedYear(year)
      const archive = await trial.readClimateArchive(year)
      if (!archive) throw new Error('eps_window_changed')
      return api.adoptEpsClimate(world, planet, branch, archive, newBranch ? name : undefined, includeTrialParameters)
    },
    onFinished: (job, { startedHere }) => {
      if (startedHere && job?.state === 'succeeded' && submittedYear !== null) {
        setSaved({ year: submittedYear, branch: job.branch })
        if (job.branch === branch) onAdopted()
      }
    },
  })
  const adopt = tracker.start
  const isAdoption = Boolean(adopt.data && adopt.data.id === tracker.job?.id)
  const saving = adopt.isPending || Boolean(adopt.data && !tracker.terminal && !tracker.lost)
  const blocker = browser ? 'apiOnly' : !available ? 'firstYear' : null
  const target = branch ?? t('common:context.base')
  const label = t('epsPreview.adopt.label')
  const button = 'atlas-tool-button atlas-lab-button'
  const error = adopt.error?.message || (isAdoption && tracker.job?.state === 'failed'
    ? tracker.job.result?.errors[0] || tracker.job.error || 'eps_publish_failed' : null)
    || (adopt.data && tracker.lost ? 'trial_source_changed' : null)
  const knownError = error && ['eps_window_changed', 'eps_archive_size', 'trial_busy', 'trial_source_changed',
    'eps_publish_failed', 'reference_anchor', 'eps_raster_unavailable', 'eps_raster_mismatch',
    'eps_mesh_mismatch', 'branch_exists'].includes(error)
  const message = error && (knownError ? t(`epsPreview.adopt.${error}`) : t('epsPreview.adopt.failed', { reason: error }))
  const savedBranch = saved?.branch && saved.branch !== branch ? saved.branch : null
  const savedSearch = new URLSearchParams(location.search)
  if (savedBranch) {
    savedSearch.set('branch', savedBranch)
    savedSearch.set('result', 'official')
    for (const key of ['trialEngine', 'trial', 'climateResult', 'draft']) savedSearch.delete(key)
  }
  return <div className="space-y-1.5">
    <div className="flex items-center gap-1.5">
      {onShow && <button type="button" className={button} onClick={onShow}>{t('epsPreview.runBar.show')}</button>}
      <button type="button" className={button} disabled={!!blocker || saving || tracker.active}
        title={blocker ? t(`epsPreview.adopt.${blocker}`) : label} aria-haspopup="dialog"
        onClick={() => {
          adopt.reset()
          setSaved(null)
          setSaveAs(!canWriteHere)
          setSaveParameters(true)
          setOpen(true)
          dialog.current?.showModal()
        }}>
        {saving ? t('epsPreview.adopt.saving') : label}
      </button>
    </div>
    {available && blocker && <p className="text-gray-400">{t(`epsPreview.adopt.${blocker}`)}</p>}
    {createPortal(<dialog ref={dialog} aria-labelledby={dialogId} onClose={() => setOpen(false)}
      onCancel={event => { if (adopt.isPending) event.preventDefault() }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-lg border border-space-border bg-space-panel p-4 text-slate-100 shadow-xl backdrop:bg-black/60">
      <h2 id={dialogId} className="text-sm font-semibold">{label}</h2>
      <form className="mt-3 space-y-3 text-xs" onSubmit={event => {
        event.preventDefault()
        if (saving || blocker || tracker.active || !maySubmitChanges || (newBranch && !validName)) return
        adopt.mutate(undefined, { onSuccess: () => dialog.current?.close() })
      }}>
        <p className="text-slate-300">{t('epsPreview.adopt.confirm', { year })}</p>
        <fieldset className="grid gap-2" disabled={adopt.isPending}>
          <legend className="sr-only">{t('epsPreview.adopt.destination')}</legend>
          <label className="flex items-center gap-2 has-[:disabled]:text-slate-400">
            <input type="radio" name={dialogId} checked={!newBranch} disabled={!canWriteHere}
              onChange={() => setSaveAs(false)} />
            {t('epsPreview.adopt.apply')} · {target}
          </label>
          {!canWriteHere && <p className="text-slate-400">{t('epsPreview.adopt.inherited')}</p>}
          <label className="flex items-center gap-2">
            <input type="radio" name={dialogId} checked={newBranch} onChange={() => setSaveAs(true)} />
            {t('epsPreview.adopt.saveAs')}
          </label>
          {newBranch && <label className="grid gap-1">
            {t('common:context.branchName')}
            <input value={branchName} onChange={event => setBranchName(event.target.value)}
              required maxLength={64} autoComplete="off"
              className="atlas-workspace-control w-full rounded border border-space-border bg-space-bg px-2 text-slate-100" />
            {name && !validName && <span className="text-amber-200">{t('common:context.branchNameHelp')}</span>}
          </label>}
        </fieldset>
        {changes.length > 0 && <section className="space-y-1.5">
          <h3 className="font-medium text-slate-200">{t('epsPreview.adopt.parameterChanges')}</h3>
          <div className="max-h-[28vh] overflow-auto"><ParameterDifferences changes={changes} /></div>
          {supported ? <label className="flex items-center gap-2">
            <input type="checkbox" checked={saveParameters} disabled={adopt.isPending}
              onChange={event => setSaveParameters(event.target.checked)} />
            {t('epsPreview.adopt.saveParameters')}
          </label> : <p className="text-amber-200">{t('epsPreview.adopt.unsupportedParameters')}</p>}
        </section>}
        {message && open && <p role="alert" className="break-words text-red-200">{message}</p>}
        <div className="flex justify-end gap-1.5">
          <button type="button" className={button} disabled={adopt.isPending}
            onClick={() => dialog.current?.close()}>{t('common:action.cancel')}</button>
          <button type="submit" className={`${button} text-neon-cyan`}
            disabled={saving || !!blocker || tracker.active || !maySubmitChanges || (newBranch && !validName)}>
            {adopt.isPending ? t('epsPreview.adopt.saving') : t('common:action.save')}
          </button>
        </div>
      </form>
    </dialog>, document.body)}
    {message && !open && <p role="alert" className="break-words text-red-200">{message}</p>}
    {saved && <p role="status" className="text-green-300">
      {t('epsPreview.adopt.saved', { branch: saved.branch ?? t('common:context.base'), year: saved.year })}
      {savedBranch && <> <Link to={{ pathname: location.pathname, search: savedSearch.toString() }}
        target="_blank" rel="noopener" className="text-neon-cyan underline underline-offset-2">
        {t('epsPreview.adopt.openBranch')}
      </Link></>}
    </p>}
  </div>
}
