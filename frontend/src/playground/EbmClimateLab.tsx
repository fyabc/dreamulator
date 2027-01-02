import TrialBranch from '../components/world/TrialBranch'
import { fastTrialDefaults, fastTrialForcing, hasWorldCo2, type FastTrialValues } from './trialParameterSync'
import { epsTrialFields, validTrialField } from '../eps/mapTrialParameters'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query'
import { Link, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client'
import { ClimateAdoption } from '../components/map/ClimateAdoption'
import { isStaticMode } from '../api/mode'
import type { ClimateTrialOptions, ClimateTrialProducts, ClimateTrialResult } from '../api/climateTrials'
import { savedClimateMapPath, validClimateTrialParameters } from '../api/climateTrials'
import type { ClimateTrialSave } from '../viewers/map/useTemperatureTrialPreview'
import { EbmTrialProgress } from './EbmTrialProgress'
import { LabStartButton } from './LabStartButton'
import { LabRunSection } from './LabRunSection'
import { LabClimateMeans, LabReadoutRow } from './LabReadout'
import { useTrialCopy } from '../projects/useTrialCopy'
import { worldOverviewPath } from '../projects/worldRoutes'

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
  inputs, blocker, parameters, explicitCO2, save, settings, viewing, onAdopted }: {
  search: URLSearchParams
  open: boolean
  onResult: (result: ClimateTrialResult, jobId: string) => void
  onTrialStart: () => void
  onDiscard: () => void
  onShow: () => void
  onBusyChange: (busy: boolean) => void
  inputs: UseQueryResult<ClimateTrialOptions>
  blocker: string | null
  parameters: FastTrialValues | null
  explicitCO2: boolean
  save: ClimateTrialSave
  settings: (run?: FastTrialValues) => ReactNode
  viewing: boolean
  onAdopted: () => void
}) {
  const { t, i18n } = useTranslation('playground')
  const location = useLocation()
  const world = search.get('world') ?? ''
  const planet = search.get('planet') ?? ''
  const branch = search.get('branch') || null
  const shownId = useRef<string | null>(null)
  const [lastResult, setLastResult] = useState<FastTrialValues | null>(null)
  const [cancelled, setCancelled] = useState(false)
  const [adopting, setAdopting] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => {
    controller.current?.abort()
    onBusyChange(false)
  }, [onBusyChange])
  const browser = isStaticMode()
  const start = useMutation({
    onError: error => {
      if (errorCode(error) === 'memory_budget') void inputs.refetch()
    },
    mutationFn: async ({ values, signal }: { values: FastTrialValues; signal: AbortSignal }) => {
      const forcing = fastTrialForcing(values, inputs.data!, explicitCO2)
      const co2Specified = hasWorldCo2(inputs.data!) || explicitCO2
      return { job: await api.startClimateTrial(world, planet, branch, forcing, signal), forcing, values, co2Specified }
    },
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
    setLastResult(submission.values)
    onResult({ ...products.data, forcing: submission.forcing }, submission.job.id)
  }, [submission, products.data, onResult])

  const current = inputs.data && parameters
  const valid = current && validClimateTrialParameters(current) &&
    epsTrialFields.atmosphere.every(field => validTrialField(current[field.key], field))
  const previousResult = lastResult && (Object.keys(lastResult) as (keyof FastTrialValues)[])
    .some(key => lastResult[key] !== current?.[key])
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
  const { builtHere, copyTask, copyTrial, saveBranch } = useTrialCopy(world, planet, browser && open && !!id,
    async (job: string) => {
      const { browserTrialForCopy } = await import('./browserEbm')
      return browserTrialForCopy(job, world, planet, branch)
    }, branch)
  const saving = save.isPending || adopting || copyTrial.isPending || saveBranch.isPending
  const state = error ? 'failed' : inputs.isPending ? 'reading' : busy ? 'running'
    : phase === 'done' ? 'done' : !valid || blocker ? 'unavailable' : 'ready'
  const saved = save.variables === id ? save.data : undefined
  const saveError = save.variables === id && save.error ? errorCode(save.error) : null
  const worldData = `/worlds/${encodeURIComponent(world)}?${new URLSearchParams(branch ? { tab: 'data', branch } : { tab: 'data' })}`
  const regionWindow = new URLSearchParams(location.search).get('window')
  const ready = Boolean(id && phase === 'done' && !error && lastResult)
  const button = 'atlas-tool-button atlas-lab-button'
  const shortfall = !browser && !busy && !ready && !blocker && valid && (!reason || reason === 'memory_budget')
    ? inputs.data?.memory_shortfall : null
  const gb = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 })
  const startButton = <LabStartButton type="submit" data-tutorial-anchor={busy ? 'trialWait' : 'trialRun'}
    disabled={!valid || Boolean(blocker) || busy || saving} />
  const clearButton = <button type="button" className={button} disabled={!lastResult || busy || saving || Boolean(saved)}
    title={t('ebm.clearHelp')} onClick={() => {
      controller.current?.abort()
      start.reset()
      setLastResult(null)
      onDiscard()
    }}>{t('ebm.clear')}</button>
  const showButton = !viewing && lastResult && <button type="button" className={button} disabled={busy} onClick={onShow}>
    {t('ebm.show')}
  </button>

  return <form className="space-y-2.5" onSubmit={event => {
    event.preventDefault()
    if (!current || !valid || blocker || busy || saving) return
    onBusyChange(true)
    onTrialStart()
    controller.current?.abort()
    controller.current = new AbortController()
    setCancelled(false)
    start.mutate({ values: current, signal: controller.current.signal })
  }}>
    <LabRunSection>
      {browser ? <div className="flex flex-wrap items-center gap-1.5">
        {startButton}
        {clearButton}
        <button type="button" className={button} disabled={!ready || saving || Boolean(saved)}
          onClick={() => { if (id) save.mutate(id) }}>
          {t(save.isPending ? 'ebm.saved.saving' : 'ebm.saved.save')}
        </button>
        {showButton}
        {builtHere && ready && id && <TrialBranch world={world} value={id} mutation={saveBranch}
          disabled={saving || Boolean(previousResult)} />}
        {builtHere && !branch && ready && id && <button type="button" className={button} disabled={saving || Boolean(previousResult)}
          title={t('ebm.browser.copyHelp')} onClick={() => copyTrial.mutate(id)}>
          {t('ebm.browser.copy')}
        </button>}
        {(copyTrial.isPending || saveBranch.isPending) && copyTask?.cancel && <button type="button" className={button}
          onClick={copyTask.cancel}>{t('ebm.browser.cancel')}</button>}
        {busy && <button type="button" onClick={() => {
          controller.current?.abort()
          start.reset()
          setCancelled(true)
        }} className="atlas-tool-button atlas-lab-button">{t('ebm.browser.cancel')}</button>}
      </div> : <ClimateAdoption
        key={id} world={world} branch={branch} available={ready}
        parameters={lastResult && { ...lastResult, ...(!submission?.co2Specified && { co2Ppm: null }) }}
        baseline={inputs.data && { ...fastTrialDefaults(inputs.data), ...(!hasWorldCo2(inputs.data) && { co2Ppm: null }) }}
        onSavingChange={setAdopting} onAdopted={onAdopted}
        beforeActions={<>{startButton}{clearButton}</>} afterActions={showButton}
        save={async (newBranch, saveParameters) => {
          if (!id) throw new Error('trial_not_finished')
          return api.adoptFastClimate(world, planet, id, newBranch, saveParameters)
        }} />}
      <dl>
        <LabReadoutRow label={t('workspace.runStatus')} status>{t('workspace.runState.' + (shortfall ? 'memory' : state))}</LabReadoutRow>
      </dl>
      {current && !valid && <p className="text-xs text-amber-200">{t('ebm.error.params')}</p>}
      {valid && blocker && <p role="status" className="text-xs text-amber-200">{t(`ebm.error.${blocker}`)}</p>}
      {shortfall && <p role={reason ? 'alert' : 'status'} className="text-xs leading-relaxed text-amber-200">
        {t('ebm.memoryShortfall', {
          cells: format.format(shortfall.cells),
          required: gb.format(Math.ceil(shortfall.required_available_bytes / 1e7) / 100),
          available: gb.format(Math.floor(shortfall.available_bytes / 1e7) / 100),
        })}
      </p>}
      {cancelled && <p role="status" className="text-xs text-gray-300">{t('ebm.browser.cancelled')}</p>}
      {copyTrial.variables === id && copyTrial.isPending && <p role="status" className="text-xs text-gray-300">
        {t('ebm.browser.copyHelp')}
      </p>}
      {copyTrial.variables === id && copyTrial.data && <Link className="text-sm text-neon-cyan underline"
        to={worldOverviewPath(copyTrial.data)}>{t('ebm.browser.openCopy')}</Link>}
      {copyTrial.variables === id && copyTrial.error && <p role="alert" className="text-xs text-amber-200">
        {t('ebm.browser.copyFailed')} {errorCode(copyTrial.error)}
      </p>}
      {phase && <EbmTrialProgress phase={phase} job={job} interrupted={Boolean(error)} open={open} starting={start.isPending} browser={browser} format={format} />}
      {reason && !shortfall && <div className="space-y-1 text-xs text-red-200">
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
      {browser && (saved ? <>
        <p role="status" className="text-neon-cyan">{t(browser ? 'ebm.saved.browserConfirmed' : 'ebm.saved.confirmed')}</p>
        {saved.surface.browser_heightmap && <Link to={`${savedClimateMapPath(world, saved)}${regionWindow
          ? `&${new URLSearchParams({ window: regionWindow })}` : ''}`}
          className="atlas-tool-button atlas-lab-button">{t('ebm.saved.openForRegion')}</Link>}
        <Link to={worldData} className="inline-flex min-h-7 items-center text-neon-cyan hover:underline">{t('trial.openData')}</Link>
      </> : <>
        <p className="text-gray-400">{t(browser ? 'ebm.saved.browserHelp' : 'ebm.saved.help')}</p>
        {saveError && <p role="alert" className="text-red-200">
          {t(saveError === 'trial_surface_missing' ? 'ebm.saved.surfaceMissing' : 'ebm.saved.saveFailed')}
        </p>}
      </>)}
    </section>}
    {settings(busy ? start.variables?.values : undefined)}
  </form>
}
