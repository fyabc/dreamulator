import { lazy, Suspense, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { isStaticMode } from '../../api/mode'
import { api } from '../../api/client'
import { fastClimateBlocker, stellarSynchronizationBlocker } from '../../api/climateSupport'
import { climateTrialOptionsKey, validClimateTrialParameters } from '../../api/climateTrials'
import type { ClimateTrialParameters, ClimateTrialResult } from '../../api/climateTrials'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import type { EpsMapSource } from '../../viewers/map/useEpsMapSource'
import { EpsResolutionPicker, EpsRunBar } from './OurEpsDemo'
import { ClimateModelPicker } from '../../playground/ClimateModelPicker'
import { persistClimateWorkspaceDraft, readClimateWorkspaceDraft, type ClimateEditScope } from '../../playground/climateWorkspaceDraft'
import type { ClimateTrialSave } from '../../viewers/map/useTemperatureTrialPreview'

const EbmClimateLab = lazy(() => import('../../playground/EbmClimateLab'))
const SavedClimateLab = lazy(() => import('../../playground/SavedClimateLab'))
export function MapTemperatureTrial({ open, labOpen, labHost, closeLab, onEditInputs, search, onResult, onTrialStart, onShow, onSavedError, trialSave, epsDemo, epsSource,
  epsRunHost, viewingEps, onRunEps, onRestoreEps, onShowEps, onClearEps, referenceOnly, onDraftCount }: {
  open: boolean
  labOpen: boolean
  labHost: HTMLElement | null
  closeLab: () => void
  onEditInputs: () => void
  search: URLSearchParams
  onResult: (result: ClimateTrialResult, jobId?: string) => void
  onTrialStart: () => void
  onShow: () => void
  onSavedError: () => void
  trialSave: ClimateTrialSave
  epsDemo?: OurEpsDemo
  epsSource?: EpsMapSource | null
  epsRunHost: HTMLElement | null
  viewingEps: boolean
  onRunEps: (parameters: ClimateTrialParameters) => void
  onRestoreEps: () => void
  onShowEps: () => void
  onClearEps: () => void
  onDraftCount: (count: number) => void
  referenceOnly: boolean
}) {
  const { t } = useTranslation('playground')
  const location = useLocation()
  const formal = !isStaticMode()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [requestedModel, setModel] = useState<'ebm' | 'eps'>('ebm')
  const model = epsDemo ? requestedModel : 'ebm'
  const saved = search.has('climateResult')
  const world = search.get('world') ?? ''
  const planet = search.get('planet') ?? ''
  const branch = search.get('branch') || null
  const inputs = useQuery({
    queryKey: [...climateTrialOptionsKey(world), planet, branch],
    queryFn: () => api.getClimateTrialInputs(world, planet, branch),
    enabled: Boolean(world && planet && !referenceOnly && !saved),
    retry: false,
  })
  const draftKey = `dreamulator-climate-edit-v1:${JSON.stringify([formal ? import.meta.env.BASE_URL : window.location.pathname, world, planet, branch])}`
  const [draft, setDraft] = useState(() => readClimateWorkspaceDraft(draftKey))
  const [branchName, setBranchName] = useState('')
  const [savedInputs, setSavedInputs] = useState(false)
  const [scopeChoice, setScopeChoice] = useState<ClimateEditScope>('climate')
  const scope = draft?.scope ?? scopeChoice
  const lab = useQuery({
    queryKey: ['parameterLab', world, branch, planet, 'climate'],
    queryFn: () => api.getParameterLab(world, planet, branch, 'climate'),
    enabled: formal && open && !referenceOnly && !saved && Boolean(inputs.data),
    retry: false,
  })
  const epsForcing = epsSource?.forcing
  const defaults = inputs.data ?? (epsForcing && {
    axial_tilt_deg: epsForcing.obliquityDeg, rotation_period_days: epsForcing.rotationPeriodDays,
  })
  const baseline = draft?.baseline ?? defaults
  const parameters = baseline ? {
    axial_tilt_deg: draft?.changes.axial_tilt_deg === null ? NaN : draft?.changes.axial_tilt_deg ?? baseline.axial_tilt_deg,
    rotation_period_days: draft?.changes.rotation_period_days === null ? NaN : draft?.changes.rotation_period_days ?? baseline.rotation_period_days,
  } : null
  const changedFields = spinFields.filter(({ key }) => draft?.changes[key] !== undefined)
  const count = changedFields.length
  useEffect(() => { if (!saved && !referenceOnly) onDraftCount(count) }, [count, onDraftCount, saved, referenceOnly])
  useEffect(() => { persistClimateWorkspaceDraft(draftKey, draft) }, [draftKey, draft])
  const valid = parameters !== null && validClimateTrialParameters(parameters)
  const fastBlocker = valid && inputs.data
    ? parameters.axial_tilt_deg > 90 ? 'fast_obliquity_range' : fastClimateBlocker(
        parameters.rotation_period_days, inputs.data.orbital_period_days,
        inputs.data.co2_mole_fraction, inputs.data.climate_input,
      )
    : null
  const epsBlocker = valid && epsForcing
    ? stellarSynchronizationBlocker(parameters.rotation_period_days, epsForcing.orbitalPeriodDays) ??
      epsForcing.legacyRadiationBlocker ?? null
    : null
  const revision = draft?.revision ?? (defaults && baseline &&
    baseline.axial_tilt_deg === defaults.axial_tilt_deg && baseline.rotation_period_days === defaults.rotation_period_days
    ? lab.data?.revision : undefined)
  const save = useMutation({
    mutationFn: async () => {
      if (!parameters || !revision) throw new Error('Missing climate editor revision')
      const values = Object.fromEntries(changedFields.map(({ key }) => [`planet.${key}`, parameters[key]]))
      return scope === 'world'
        ? api.saveParameterLabBranch(world, planet, branch, branchName.trim(), values, { climate: revision })
        : api.saveParameterLab(world, planet, branch, revision, values, 'climate')
    },
    onSuccess: async (next) => {
      setDraft(null)
      persistClimateWorkspaceDraft(draftKey, null)
      onDraftCount(0)
      setSavedInputs(true)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: climateTrialOptionsKey(world) }),
        queryClient.invalidateQueries({ queryKey: ['climate-input', world] }),
        queryClient.invalidateQueries({ queryKey: ['parameterLab', world] }),
        queryClient.invalidateQueries({ queryKey: ['buildPlan', world] }),
        queryClient.invalidateQueries({ queryKey: ['branches', world] }),
      ])
      if (scope === 'world' && next.branch) {
        const search = new URLSearchParams(location.search)
        search.set('branch', next.branch)
        search.set('result', 'official')
        for (const key of ['ourEpsPreview', 'trial', 'climateResult']) search.delete(key)
        navigate({ pathname: location.pathname, search: search.toString() })
      }
    },
  })
  const staleDraft = Boolean(revision && lab.data && revision !== lab.data.revision)
  const canSave = formal && Boolean(lab.data && !lab.data.read_only && revision && count && valid &&
    !staleDraft && model === 'ebm' && parameters && parameters.axial_tilt_deg <= 90 &&
    (scope === 'climate' ? !fastBlocker && lab.data.parameters.every(parameter => parameter.editable)
      : /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(branchName.trim())))

  const change = (key: keyof ClimateTrialParameters, value: number) => {
    if (!baseline) return
    setSavedInputs(false)
    save.reset()
    setDraft(previous => {
      const changes = { ...previous?.changes }
      const start = previous?.baseline ?? {
        axial_tilt_deg: baseline.axial_tilt_deg, rotation_period_days: baseline.rotation_period_days,
      }
      if (value === start[key]) delete changes[key]
      else changes[key] = Number.isFinite(value) ? value : null
      return Object.keys(changes).length ? {
        baseline: start, revision: previous?.revision ?? lab.data?.revision ?? null, changes, scope,
      } : null
    })
  }
  const reload = async () => {
    const [nextInputs, nextLab] = await Promise.all([inputs.refetch(), lab.refetch()])
    if (!nextInputs.data || !nextLab.data) return
    const { axial_tilt_deg, rotation_period_days } = nextInputs.data
    setDraft(previous => {
      if (!previous) return previous
      const base = { axial_tilt_deg, rotation_period_days }
      const changes = { ...previous.changes }
      for (const { key } of spinFields) if (changes[key] === base[key]) delete changes[key]
      return Object.keys(changes).length ? { ...previous, baseline: base, changes, revision: nextLab.data.revision } : null
    })
    save.reset()
  }
  const settings = parameters && <TrialParameters values={parameters} disabled={save.isPending} onChange={change} />
  const epsSelected = model === 'eps'
  const content = referenceOnly
    ? <p role="status" className="text-xs leading-relaxed text-gray-300">{t('ebm.error.reference_anchor')}</p>
    : <>
    {(!saved || epsDemo) && <div className="mb-3">
      <ClimateModelPicker value={model} fastBlocker={fastBlocker} epsBlocker={epsBlocker}
        epsAvailable={Boolean(epsDemo && epsRunHost)} onChange={setModel} />
    </div>}
    {!saved && <div className="mb-3 space-y-1.5 border-b border-space-border pb-2 text-xs">
      {formal && <label className="flex items-center justify-between gap-1 text-gray-300">
        <span>{t('workspace.scope')}</span>
        <select value={scope} disabled={save.isPending} onChange={event => {
          const next = event.target.value === 'world' ? 'world' : 'climate'
          setScopeChoice(next)
          setDraft(previous => previous ? { ...previous, scope: next } : null)
          setSavedInputs(false)
          save.reset()
        }} className="min-h-8 min-w-0 rounded border border-space-border bg-space-bg px-1 text-gray-200">
          <option value="climate">{t('workspace.climateOnly')}</option>
          <option value="world">{t('workspace.wholeWorld')}</option>
        </select>
      </label>}
      <p className="text-gray-400">{t('workspace.terrainHint')}</p>
    </div>}
    {!saved && (count > 0 || savedInputs) && (
      <div className="mb-3 space-y-1.5 border-b border-space-border pb-2 text-xs">
      {count > 0 && baseline && parameters && <>
        <details>
          <summary className="cursor-pointer font-medium text-amber-200">{t('workspace.unsaved', { count })}</summary>
          {changedFields.map(({ key, label }) => <div key={key} className="flex flex-wrap items-baseline justify-between gap-x-2 text-gray-300">
          <span>{t(`params.${label}`)} · {t('workspace.valueChange', {
            before: Math.round(baseline[key] * 10000) / 10000, after: Number.isFinite(parameters[key]) ? parameters[key] : '—',
          })}</span>
          <button type="button" disabled={save.isPending} onClick={() => change(key, baseline[key])}
            className="text-neon-cyan underline underline-offset-2">{t('workspace.undo')}</button>
          </div>)}
        </details>
        {formal && <>
          {model === 'eps' ? <p className="text-gray-400">{t('workspace.epsDraft')}</p>
            : lab.data && !lab.data.read_only && <>
              {scope === 'world' ? <label className="block text-gray-300">
                {t('workspace.branchName')}
                <input value={branchName} maxLength={64} disabled={save.isPending} autoComplete="off"
                  onChange={event => setBranchName(event.target.value)}
                  className="mt-1 min-h-8 w-full rounded border border-space-border bg-space-bg px-2"
                  placeholder="climate-variant" />
                <span className="mt-1 block text-gray-400">{t('workspace.forkHint')}</span>
              </label> : !lab.data.parameters.every(parameter => parameter.editable) &&
                <p className="text-gray-400">{t('workspace.climateLocked')}</p>}
              <button type="button" disabled={!canSave || save.isPending} onClick={() => save.mutate()}
                className="atlas-tool-button min-h-8 text-xs">
                {t(save.isPending ? 'workspace.saving' : scope === 'world' ? 'workspace.saveAs' : 'workspace.saveClimate')}
              </button>
            </>}
          {lab.isError && <p className="text-gray-400">{t('workspace.unavailable')}</p>}
          {(staleDraft || save.isError) && <p role="alert" className="text-amber-200">
            {t(staleDraft ? 'workspace.stale' : 'workspace.saveError')}
            {' '}<button type="button" onClick={() => { void reload() }} className="underline">{t('trial.retry')}</button>
          </p>}
        </>}
      </>}
      {savedInputs && <p role="status" className="text-green-300">{t('workspace.saved')}</p>}
      </div>
    )}
    {!saved && !epsSelected && <>
      {settings}
      {!parameters && inputs.isPending && <p role="status" className="text-xs text-gray-300">{t('ebm.readingInputs')}</p>}
    </>}
    {epsSelected && epsDemo && <div className="space-y-3">
      <p className="text-xs leading-relaxed text-gray-300">{t('epsPreview.runBar.settingsHint')}</p>
      {epsForcing?.co2AssumedZero && <p className="text-xs text-amber-200">{t('ebm.model.eps.missingCo2')}</p>}
      {settings}
      <EpsResolutionPicker value={epsDemo.resolution} onChange={epsDemo.setResolution} disabled={save.isPending} />
    </div>}
    {epsDemo && epsRunHost && (epsSelected || epsDemo.active || epsDemo.savedCheckpoint) && createPortal(
      <EpsRunBar trial={epsDemo} canStart={epsSelected} inputReady={Boolean(epsSource?.read)}
        inputBlocker={parameters && !valid ? 'params' : epsBlocker} viewing={viewingEps}
        onRun={() => { if (valid) onRunEps(parameters) }} onRestore={onRestoreEps} onShow={onShowEps} onClear={onClearEps} />,
      epsRunHost,
    )}
  </>
  return <>
    {content}
    {labHost && createPortal(<div onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        event.stopPropagation()
        closeLab()
      }
    }}>
      {referenceOnly ? <p role="status" className="text-xs leading-relaxed text-gray-300">{t('ebm.error.reference_anchor')}</p> : <>
        {import.meta.env.DEV && import.meta.env.VITE_EPS_LIVE_PREVIEW === '1' && formal && !saved &&
          <Link to="/dev/eps" state={{ backTo: location.pathname + location.search }} className="atlas-tool-button mb-3 text-xs">
            {t('epsPreview.open')}
          </Link>}
        <Suspense fallback={<p role="status" className="text-xs text-gray-400">{t('ebm.readingInputs')}</p>}>
          {saved ? <SavedClimateLab search={search} onResult={onResult} onShow={onShow} onError={onSavedError} />
            : <EbmClimateLab search={search} open={labOpen} onResult={onResult} onTrialStart={onTrialStart} onShow={onShow} onEditInputs={onEditInputs}
                inputs={inputs} blocker={fastBlocker} parameters={parameters} save={trialSave} />}
        </Suspense>
      </>}
    </div>, labHost)}
  </>
}

const spinFields = [
  { key: 'axial_tilt_deg', label: 'tilt', max: 180 },
  { key: 'rotation_period_days', label: 'rotation', max: undefined },
] as const

function TrialParameters({ values, disabled, onChange }: {
  values: ClimateTrialParameters
  disabled: boolean
  onChange: (key: keyof ClimateTrialParameters, value: number) => void
}) {
  const { t } = useTranslation('playground')
  return <fieldset disabled={disabled} className="space-y-2">
    <legend className="mb-2 text-xs font-semibold text-gray-200">{t('params.title')}</legend>
    {spinFields.map(({ key, label, max }) => <label key={key} className="flex items-center justify-between gap-2 text-xs text-gray-300">
      <span>{t(`params.${label}`)}</span>
      <input type="number" required step="any" min={0} max={max}
        value={Number.isFinite(values[key]) ? values[key] : ''}
        onChange={event => onChange(key, event.target.valueAsNumber)}
        className="w-24 shrink-0 rounded border border-space-border bg-space-surface px-2 py-1.5 text-right text-sm tabular-nums text-gray-200 focus-visible:outline focus-visible:outline-neon-cyan disabled:opacity-70" />
    </label>)}
  </fieldset>
}
