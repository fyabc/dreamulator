import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { tutorialMilestone } from '../tutorial/tutorialProgress'
import { api } from '../api/client'
import { isStaticMode } from '../api/mode'
import type { ClimateTrialForcing, ClimateTrialOptions, ClimateTrialParameters, ClimateTrialProducts, ClimateTrialResult } from '../api/climateTrials'
import { savedClimateMapPath, validClimateTrialParameters } from '../api/climateTrials'
import type { ClimateTrialSave } from '../viewers/map/useTemperatureTrialPreview'
import { EbmTrialProgress } from './EbmTrialProgress'
import { LabStartButton } from './LabStartButton'
import { LabRunSection } from './LabRunSection'
import { LabClimateMeans, LabReadoutRow } from './LabReadout'

function errorCode(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

/** Use CVT cell areas for the fast solver's annual temperature and reference-day rainfall. */
function fastClimateMeans({ mesh, yearly }: ClimateTrialProducts) {
  let temperature = 0
  let rainPerDay = 0
  let area = 0
  const referenceYearDays = 365.25
  for (const [index, cell] of mesh.cells.entries()) {
    const cellArea = cell.area_km2 ?? 0
    const temp = yearly?.tMeanC[index] ?? cell.temperature_C
    const rainPerYear = yearly ? yearly.pMeanMmPerMonth[index] * 12 : cell.precipitation_mm
    if (temp == null || rainPerYear == null || !Number.isFinite(temp) || !Number.isFinite(rainPerYear) ||
      !Number.isFinite(cellArea) || cellArea <= 0) continue
    area += cellArea
    temperature += temp * cellArea
    rainPerDay += rainPerYear * cellArea / referenceYearDays
  }
  return area > 0 ? { airTemperature2mC: temperature / area, precipitationMmPerDay: rainPerDay / area } : undefined
}

export default function EbmClimateLab({ search, open, onResult, onTrialStart, onDiscard, onShow, onBusyChange,
  inputs, blocker, parameters, save, settings }: {
  search: URLSearchParams
  open: boolean
  onResult: (result: ClimateTrialResult, jobId: string) => void
  onTrialStart: () => void
  onDiscard: () => void
  onShow: () => void
  onBusyChange: (busy: boolean) => void
  inputs: UseQueryResult<ClimateTrialOptions>
  blocker: string | null
  parameters: ClimateTrialParameters | null
  save: ClimateTrialSave
  settings: ReactNode
}) {
  const { t, i18n } = useTranslation('playground')
  const queryClient = useQueryClient()
  const location = useLocation()
  const navigate = useNavigate()
  const world = search.get('world') ?? ''
  const planet = search.get('planet') ?? ''
  const branch = search.get('branch') || null
  const shownId = useRef<string | null>(null)
  const [lastResult, setLastResult] = useState<ClimateTrialForcing | null>(null)
  const [cancelled, setCancelled] = useState(false)
  const [branchName, setBranchName] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => {
    controller.current?.abort()
    onBusyChange(false)
  }, [onBusyChange])
  const browser = isStaticMode()
  const start = useMutation({
    mutationFn: async ({ forcing, signal }: { forcing: ClimateTrialForcing; signal: AbortSignal }) => ({
      job: await api.startClimateTrial(world, planet, branch, {
        axial_tilt_deg: forcing.axial_tilt_deg,
        rotation_period_days: forcing.rotation_period_days,
      }, signal), forcing,
    }),
  })
  const id = start.data?.job.id
  const status = useQuery({
    queryKey: ['climate-trial-job', world, planet, id],
    queryFn: ({ signal }) => api.getClimateTrial(world, planet, id!, signal), enabled: Boolean(id), retry: 1,
    refetchInterval: query => query.state.status !== 'error' && query.state.data?.state !== 'succeeded' &&
      query.state.data?.state !== 'failed' ? 650 : false,
  })
  const job = status.data ?? start.data?.job
  const products = useQuery({
    queryKey: ['climate-trial-products', world, planet, id],
    queryFn: () => api.getClimateTrialProducts(world, planet, id!), enabled: job?.state === 'succeeded',
    staleTime: Infinity, gcTime: 0, retry: false,
  })
  const submission = start.data
  useEffect(() => {
    if (!submission || !products.data || shownId.current === submission.job.id) return
    shownId.current = submission.job.id
    setLastResult(submission.forcing)
    onResult({ ...products.data, forcing: submission.forcing }, submission.job.id)
  }, [submission, products.data, onResult])

  const current = inputs.data && parameters ? { ...inputs.data, ...parameters } : null
  const valid = current && validClimateTrialParameters(current)
  const previousResult = lastResult && (lastResult.axial_tilt_deg !== current?.axial_tilt_deg ||
    lastResult.rotation_period_days !== current?.rotation_period_days)
  const loadingProducts = job?.state === 'succeeded' && products.isPending
  const running = job?.state === 'queued' || job?.state === 'running'
  const busy = start.isPending || running || loadingProducts
  useEffect(() => { onBusyChange(busy) }, [busy, onBusyChange])
  const means = useMemo(() => products.data && fastClimateMeans(products.data), [products.data])
  const error = inputs.error ?? start.error ?? status.error ?? products.error ?? job?.error
  const reason = error ? errorCode(error) : null
  const errorKey = `ebm.error.${reason}`
  const buildPath = `/worlds/${encodeURIComponent(world)}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`
  const retry = inputs.isError ? inputs.refetch : status.isError ? status.refetch : products.isError ? products.refetch : null
  const phase = start.isPending ? 'queued' : job?.state === 'succeeded' ? (products.data ? 'done' : 'loading') : job?.stage
  const format = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 0 })
  const fork = useMutation({
    mutationFn: (jobId: string) => api.saveClimateTrialBranch(world, planet, jobId, branchName.trim()),
    onSuccess: ({ name }) => {
      tutorialMilestone({ type: 'forked', world, planet, base: branch, branch: name })
      void queryClient.invalidateQueries({ queryKey: ['world', world] })
      void queryClient.invalidateQueries({ queryKey: ['branches', world] })
      const next = new URLSearchParams(location.search)
      next.set('branch', name)
      next.delete('trial')
      void navigate(`${location.pathname}?${next}`)
    },
  })
  const saving = save.isPending || fork.isPending
  const state = error ? 'failed' : inputs.isPending ? 'reading' : busy ? 'running'
    : phase === 'done' ? 'done' : !valid || blocker ? 'unavailable' : 'ready'
  const forkError = fork.variables === id && fork.error ? errorCode(fork.error) : null
  const saved = save.variables === id ? save.data : undefined
  const saveError = save.variables === id && save.error ? errorCode(save.error) : null
  const worldData = `/worlds/${encodeURIComponent(world)}?${new URLSearchParams(branch ? { tab: 'data', branch } : { tab: 'data' })}`
  const regionWindow = new URLSearchParams(location.search).get('window')

  return <form className="space-y-2.5" onSubmit={event => {
    event.preventDefault()
    if (!current || !valid || blocker || busy || saving) return
    onBusyChange(true)
    onTrialStart()
    controller.current?.abort()
    controller.current = new AbortController()
    setCancelled(false)
    start.mutate({ forcing: current, signal: controller.current.signal })
  }}>
    <LabRunSection>
      <div className="flex flex-wrap items-center gap-1.5">
        <LabStartButton type="submit" data-tutorial-anchor={busy ? 'trialWait' : 'trialRun'}
          disabled={!valid || Boolean(blocker) || busy || saving} />
        {lastResult && <button type="button" disabled={busy} onClick={onShow} className="atlas-tool-button atlas-lab-button">{t('ebm.show')}</button>}
        {browser && busy && <button type="button" onClick={() => {
          controller.current?.abort()
          start.reset()
          setCancelled(true)
        }} className="atlas-tool-button atlas-lab-button">{t('ebm.browser.cancel')}</button>}
      </div>
      <dl>
        <LabReadoutRow label={t('workspace.runStatus')} status>{t('workspace.runState.' + state)}</LabReadoutRow>
      </dl>
      {inputs.data && inputs.data.co2_mole_fraction == null && !blocker &&
        <p className="text-xs text-amber-200">{t('ebm.model.fast.missingCo2')}</p>}
      {current && !valid && <p className="text-xs text-amber-200">{t('ebm.error.params')}</p>}
      {valid && blocker && <p role="status" className="text-xs text-amber-200">{t(`ebm.error.${blocker}`)}</p>}
      {cancelled && <p role="status" className="text-xs text-gray-300">{t('ebm.browser.cancelled')}</p>}
      {phase && <EbmTrialProgress phase={phase} job={job} interrupted={Boolean(error)} open={open} starting={start.isPending} browser={browser} format={format} />}
      {reason && <div className="space-y-1 text-xs text-red-200">
        <p role="alert">{t(i18n.exists(errorKey, { ns: 'playground' }) ? errorKey : 'ebm.error.generic')}</p>
        {(reason === 'build_mesh' || reason === 'build_inputs') && <Link to={buildPath} className="inline-flex min-h-8 items-center text-neon-cyan underline">{t('ebm.openWorld')}</Link>}
        {retry && <button type="button" className="atlas-tool-button atlas-lab-button" onClick={() => void retry()}>{t('trial.retry')}</button>}
        <details className="text-gray-300"><summary className="cursor-pointer">{t('error.details')}</summary>
          <p className="max-h-40 overflow-auto whitespace-pre-wrap break-words">{job?.error_detail ?? reason}</p></details>
      </div>}
    </LabRunSection>
    {means && <LabClimateMeans means={means} period="annual" temperatureAt2m={false} />}
    {id && phase === 'done' && !error && <section className="space-y-2 border-t border-space-border pt-2.5 text-xs">
      <h3 className="font-semibold text-gray-100">{t('workspace.trialResults')}</h3>
      {lastResult && <p className="text-gray-300">{t(previousResult ? 'status.previousResult' : 'ebm.ready', {
        cells: format.format(job?.cells ?? 0), seconds: format.format(job?.elapsed_seconds ?? 0),
      })}</p>}
      {saved ? <>
        <p role="status" className="text-neon-cyan">{t(browser ? 'ebm.saved.browserConfirmed' : 'ebm.saved.confirmed')}</p>
        {saved.surface.browser_heightmap && <Link to={`${savedClimateMapPath(world, saved)}${regionWindow
          ? `&${new URLSearchParams({ window: regionWindow })}` : ''}`}
          className="atlas-tool-button atlas-lab-button">{t('ebm.saved.openForRegion')}</Link>}
        <Link to={worldData} className="inline-flex min-h-7 items-center text-neon-cyan hover:underline">{t('trial.openData')}</Link>
      </> : <>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={saving} onClick={() => save.mutate(id)} className="atlas-tool-button atlas-lab-button">
            {t(save.isPending ? 'ebm.saved.saving' : 'ebm.saved.save')}
          </button>
          <button type="button" disabled={saving} onClick={() => {
            controller.current?.abort()
            start.reset()
            setLastResult(null)
            onDiscard()
          }} className="atlas-tool-button atlas-lab-button">{t('ebm.discard')}</button>
        </div>
        <p className="text-gray-400">{t(browser ? 'ebm.saved.browserHelp' : 'ebm.saved.help')}</p>
        {saveError && <p role="alert" className="text-red-200">
          {t(saveError === 'trial_surface_missing' ? 'ebm.saved.surfaceMissing' : 'ebm.saved.saveFailed')}
        </p>}
      </>}
      {!browser && <div className="space-y-1.5 border-t border-space-border pt-2">
        <label className="block text-gray-200">
          {t('ebm.fork.name')}
          <input data-tutorial-anchor="trialBranch" value={branchName} onChange={event => setBranchName(event.target.value)} maxLength={64}
            disabled={saving} autoComplete="off" placeholder="climate-variant"
            className="mt-1 min-h-7 w-full rounded border border-space-border bg-space-bg px-2 text-gray-100 max-md:min-h-8" />
        </label>
        <p className="text-gray-400">{t('ebm.fork.help')}</p>
        <button type="button" disabled={saving || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(branchName.trim())}
          onClick={() => fork.mutate(id)} className="atlas-tool-button atlas-lab-button">
          {t(fork.isPending ? 'ebm.fork.saving' : 'ebm.fork.save')}
        </button>
        {forkError && <p role="alert" className="text-red-200">
          {t(i18n.exists(`ebm.fork.${forkError}`, { ns: 'playground' }) ? `ebm.fork.${forkError}` : 'ebm.fork.failed')}
        </p>}
      </div>}
    </section>}
    {settings}
  </form>
}
