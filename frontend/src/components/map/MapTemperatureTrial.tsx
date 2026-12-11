import { lazy, Suspense, useEffect, useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { isStaticMode } from '../../api/mode'
import { api } from '../../api/client'
import { fastClimateBlocker, stellarSynchronizationBlocker } from '../../api/climateSupport'
import { climateTrialOptionsKey, validClimateTrialParameters } from '../../api/climateTrials'
import type { ClimateTrialParameters, ClimateTrialResult } from '../../api/climateTrials'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import type { EpsMapSource } from '../../viewers/map/useEpsMapSource'
import { EpsResolutionPicker, EpsRunBar } from './OurEpsDemo'
import { ClimateModelPicker } from '../../playground/ClimateModelPicker'
import { climateModels, type ClimateModel } from '../../playground/climateModels'
import { LabStartButton } from '../../playground/LabStartButton'
import { LabRunSection } from '../../playground/LabRunSection'
import AtlasIcon from '../AtlasIcon'
import { LabTabs } from '../../playground/LabTabs'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import type { ClimateTrialSave } from '../../viewers/map/useTemperatureTrialPreview'

const EbmClimateLab = lazy(() => import('../../playground/EbmClimateLab'))
const SavedClimateLab = lazy(() => import('../../playground/SavedClimateLab'))
const labLayers = ['geology', 'climate'] as const

type LabLayer = typeof labLayers[number]
type TrialOverrides = Partial<Record<keyof ClimateTrialParameters, number | null>>

export function MapTemperatureTrial({ labOpen, labHost, labTabsHost, closeLab, search, onResult, onTrialStart, onDiscard, onShow, onSavedError, trialSave, epsDemo, epsSource,
  viewingEps, onRunEps, onRestoreEps, onShowEps, onClearEps, referenceOnly }: {
  labOpen: boolean
  labHost: HTMLElement | null
  labTabsHost: HTMLElement | null
  closeLab: () => void
  search: URLSearchParams
  onResult: (result: ClimateTrialResult, jobId?: string) => void
  onTrialStart: () => void
  onDiscard: () => void
  onShow: () => void
  onSavedError: () => void
  trialSave: ClimateTrialSave
  epsDemo?: OurEpsDemo
  epsSource?: EpsMapSource | null
  viewingEps: boolean
  onRunEps: (parameters: ClimateTrialParameters) => void
  onRestoreEps: () => void
  onShowEps: () => void
  onClearEps: () => void
  referenceOnly: boolean
}) {
  const { t } = useTranslation('playground')
  const location = useLocation()
  const browser = isStaticMode()
  const tabsId = useId()
  const layerTabsId = tabsId + '-layers'
  const [layer, setLayer] = useState<LabLayer>('climate')
  const [model, setModel] = useState<ClimateModel>('ebm')
  const [settingsOpen, setSettingsOpen] = useState(true)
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
  const storageScope = JSON.stringify([browser ? window.location.pathname : import.meta.env.BASE_URL, world, planet, branch])
  // Older versions shared one draft for formal edits and trials. Keep those values as trial overrides.
  const overridesKey = 'dreamulator-climate-trial-overrides-v1:' + storageScope
  const [overrides, setOverrides] = useState<TrialOverrides>(() =>
    readWorkspaceDraft<TrialOverrides>(overridesKey) ??
    readWorkspaceDraft<{ changes: TrialOverrides }>('dreamulator-climate-edit-v1:' + storageScope)?.changes ?? {})
  useEffect(() => { writeWorkspaceDraft(overridesKey, overrides) }, [overrides, overridesKey])
  const overrideCount = Object.keys(overrides).length

  const epsForcing = epsSource?.forcing
  const epsDefaults = epsForcing && {
    axial_tilt_deg: epsForcing.obliquityDeg, rotation_period_days: epsForcing.rotationPeriodDays,
  }
  const fastParameters = applyOverrides(inputs.data, overrides)
  const epsParameters = applyOverrides(epsDefaults, overrides)
  const validFast = fastParameters !== null && validClimateTrialParameters(fastParameters)
  const validEps = epsParameters !== null && validClimateTrialParameters(epsParameters)
  const fastBlocker = validFast && inputs.data
    ? fastParameters.axial_tilt_deg > 90 ? 'fast_obliquity_range' : fastClimateBlocker(
        fastParameters.rotation_period_days, inputs.data.orbital_period_days,
        inputs.data.co2_mole_fraction, inputs.data.climate_input,
      )
    : null
  const epsBlocker = validEps && epsForcing
    ? stellarSynchronizationBlocker(epsParameters.rotation_period_days, epsForcing.orbitalPeriodDays) ??
      epsForcing.legacyRadiationBlocker ?? null
    : null

  function trialSettings(engine: 'ebm' | 'eps', values: ClimateTrialParameters | null,
    defaults: ClimateTrialParameters | null | undefined) {
    if (!values || !defaults) return null
    const settingsId = tabsId + '-settings-' + engine
    return <section aria-labelledby={settingsId + '-toggle'} className="border-t border-space-border pt-1.5">
      <h3 className="text-xs font-semibold">
        <button type="button" id={settingsId + '-toggle'} aria-expanded={settingsOpen} aria-controls={settingsId}
          onClick={() => setSettingsOpen(open => !open)}
          className="flex min-h-9 w-full items-center gap-2 text-left text-gray-100 hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
          <AtlasIcon name="chevronDown" className={`size-3.5 shrink-0 ${settingsOpen ? '' : '-rotate-90'}`} />
          {t('workspace.trialParameters')}
          {overrideCount > 0 && <>
            <span className="text-neon-cyan" aria-hidden="true">{overrideCount}</span>
            <span className="sr-only">{t('workspace.trialOverrides', { count: overrideCount })}</span>
          </>}
        </button>
      </h3>
      <div id={settingsId} hidden={!settingsOpen} className="space-y-3 pb-2 pt-1 text-xs">
        <p className="text-gray-300">{t('workspace.trialParametersHelp')}</p>
        {engine === 'eps' && epsDemo && <fieldset className="space-y-2">
          <legend className="mb-1 font-semibold text-gray-100">{t('workspace.modelSettings')}</legend>
          <EpsResolutionPicker value={epsDemo.resolution} onChange={epsDemo.setResolution} />
          {epsForcing?.co2AssumedZero && <p className="text-amber-200">{t('ebm.model.eps.missingCo2')}</p>}
        </fieldset>}
        <TrialParameters values={values} onChange={(key, value) => setOverrides(previous => {
          const next = { ...previous }
          if (value === defaults[key]) delete next[key]
          else next[key] = Number.isFinite(value) ? value : null
          return next
        })} />
        {overrideCount > 0 && <button type="button" onClick={() => {
          setOverrides({})
          document.getElementById(settingsId + '-toggle')?.focus()
        }}
          className="atlas-tool-button min-h-9 text-xs">{t('workspace.resetTrialParameters')}</button>}
      </div>
    </section>
  }

  const climatePanels = {
    ebm: <Suspense fallback={<LabRunSection>
      <LabStartButton disabled />
      <p role="status" className="text-xs text-gray-400">{t('ebm.readingInputs')}</p>
    </LabRunSection>}>
      {saved ? <>
        <LabRunSection><LabStartButton disabled title={t('workspace.savedTrialInputHint')} /></LabRunSection>
        <SavedClimateLab search={search} onResult={onResult} onShow={onShow} onError={onSavedError} />
      </> : <EbmClimateLab search={search} open={labOpen && layer === 'climate' && model === 'ebm'} onResult={onResult}
        onTrialStart={onTrialStart} onDiscard={onDiscard} onShow={onShow}
        inputs={inputs} blocker={fastBlocker} parameters={fastParameters} save={trialSave}
        settings={trialSettings('ebm', fastParameters, inputs.data)} />}
    </Suspense>,
    eps: epsDemo ? <EpsRunBar trial={epsDemo} inputReady={Boolean(epsSource?.read && epsParameters)}
      inputBlocker={epsParameters && !validEps ? 'params' : epsBlocker} viewing={viewingEps}
      settings={trialSettings('eps', epsParameters, epsDefaults)}
      onRun={() => { if (validEps) onRunEps(epsParameters) }} onRestore={onRestoreEps} onShow={onShowEps} onClear={onClearEps} />
      : <LabRunSection>
        <LabStartButton disabled />
        <p role="status" className="text-xs text-gray-400">{t('workspace.epsUnavailable')}</p>
      </LabRunSection>,
    epsPlus: <LabRunSection><LabStartButton disabled /></LabRunSection>,
  }
  const layerPanels: Record<LabLayer, ReactNode> = {
    geology: <p className="text-xs text-gray-400">{t('workspace.geologyInDevelopment')}</p>,
    climate: <>
      <p className="text-xs text-gray-300">{t('workspace.labHelp')}</p>
      <ClimateModelPicker id={tabsId} value={model} onChange={setModel} />
      <div className="grid min-h-8 text-xs leading-4 text-gray-300">
        {climateModels.map(option => <p key={option} id={`${tabsId}-intro-${option}`}
          aria-hidden={model !== option} className={`col-start-1 row-start-1 ${model !== option ? 'invisible' : ''}`}>
          {t(`workspace.algorithmIntro.${option}`)}
        </p>)}
      </div>
      {climateModels.map(option =>
        <div key={option} role="tabpanel" id={`${tabsId}-panel-${option}`} aria-labelledby={`${tabsId}-tab-${option}`}
          aria-describedby={`${tabsId}-intro-${option}`}
          hidden={model !== option} tabIndex={0} className="space-y-2.5 focus-visible:outline focus-visible:outline-neon-cyan">
          {referenceOnly && option !== 'epsPlus' ? <LabRunSection>
            <LabStartButton disabled />
            <p role="status" className="text-xs text-gray-300">{t('ebm.error.reference_anchor')}</p>
          </LabRunSection> : climatePanels[option]}
        </div>
      )}
      {!referenceOnly && import.meta.env.DEV && import.meta.env.VITE_EPS_LIVE_PREVIEW === '1' && !browser && !saved &&
        <Link to="/dev/eps" state={{ backTo: location.pathname + location.search }} className="atlas-tool-button text-xs">
          {t('epsPreview.open')}
        </Link>}
    </>,
  }
  const layerOptions = labLayers.map(value => ({ value, label: t(`workspace.${value}Group`) }))
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    event.stopPropagation()
    closeLab()
  }
  return <>
    {labTabsHost && createPortal(<div onKeyDown={closeOnEscape}>
      <LabTabs id={layerTabsId} label={t('workspace.layers')} options={layerOptions} value={layer} onChange={setLayer}
        more={{ label: t('workspace.more'), title: t('workspace.moreLayers') }} />
    </div>, labTabsHost)}
    {labHost && createPortal(<div onKeyDown={closeOnEscape}>
      {labLayers.map(option =>
        <section key={option} role="tabpanel" id={`${layerTabsId}-panel-${option}`}
          aria-labelledby={`${layerTabsId}-tab-${option}`} hidden={layer !== option} tabIndex={0}
          className="space-y-3 focus-visible:outline focus-visible:outline-neon-cyan">
          {layerPanels[option]}
        </section>
      )}
    </div>, labHost)}
  </>
}

const spinFields = [
  { key: 'axial_tilt_deg', label: 'tilt', max: 180 },
  { key: 'rotation_period_days', label: 'rotation', max: undefined },
] as const

function applyOverrides(
  defaults: ClimateTrialParameters | undefined | null, overrides: TrialOverrides,
): ClimateTrialParameters | null {
  if (!defaults) return null
  return {
    axial_tilt_deg: overrides.axial_tilt_deg === null ? NaN : overrides.axial_tilt_deg ?? defaults.axial_tilt_deg,
    rotation_period_days: overrides.rotation_period_days === null ? NaN : overrides.rotation_period_days ?? defaults.rotation_period_days,
  }
}

function TrialParameters({ values, onChange }: {
  values: ClimateTrialParameters
  onChange: (key: keyof ClimateTrialParameters, value: number) => void
}) {
  const { t } = useTranslation('playground')
  return <fieldset className="space-y-2">
    <legend className="mb-1 font-semibold text-gray-100">{t('workspace.orbitSettings')}</legend>
    {spinFields.map(({ key, label, max }) => <label key={key} className="flex items-center justify-between gap-2 text-xs text-gray-300">
      <span>{t(`params.${label}`)}</span>
      <input type="number" required step="any" min={0} max={max}
        value={Number.isFinite(values[key]) ? values[key] : ''}
        onChange={event => onChange(key, event.target.valueAsNumber)}
        className="w-24 shrink-0 rounded border border-space-border bg-space-surface px-2 py-1.5 text-right text-sm tabular-nums text-gray-200 focus-visible:outline focus-visible:outline-neon-cyan disabled:opacity-70" />
    </label>)}
  </fieldset>
}
