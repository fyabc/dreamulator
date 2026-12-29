import { orderedAlbedos, surfaceFromParameters } from '../../eps/surfaceSettings'
import { lazy, Suspense, useEffect, useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { isStaticMode } from '../../api/mode'
import { applyGasChanges, closed, gasChanges, significant, type Composition } from '../../atmosphere/mixture'
import { AtmosphereEditor } from '../../atmosphere/AtmosphereEditor'
import { carbonId, toPpm } from '../../api/parameterRegistry'
import { api } from '../../api/client'
import { fastClimateBlocker } from '../../api/climateSupport'
import { climateTrialOptionsKey, validClimateTrialParameters } from '../../api/climateTrials'
import type { ClimateTrialResult } from '../../api/climateTrials'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import type { EpsMapSource } from '../../viewers/map/useEpsMapSource'
import type { EpsMapEnvironment } from '../../eps/mapSurface'
import { defaultStockSpectralResolution } from '../../eps/stockSpectralGrid'
import { defaultStockMapTimestepMinutes } from '../../eps/stockMapCalendar'
import { applyTrialOverrides, epsTrialBlocker, epsTrialDefaults, epsTrialEnvironment, epsTrialFields,
  spinTrialFields, type TrialOverrides } from '../../eps/mapTrialParameters'
import { EpsResolutionPicker, EpsRunBar, EpsTimestepPicker } from './OurEpsDemo'
import { EpsClimateAdoption } from './EpsClimateAdoption'
import { ClimateModelPicker } from '../../playground/ClimateModelPicker'
import { climateModels, type ClimateModel } from '../../playground/climateModels'
import { LabStartButton } from '../../playground/LabStartButton'
import { LabRunSection } from '../../playground/LabRunSection'
import { LabTabs } from '../../playground/LabTabs'
import { ClimateTrialSettings, TrialParameterFields, TrialSettingGroup } from '../../playground/ClimateTrialSettings'
import { clearTrialOverrides, fastTrialDefaults, matchingEditor, trialBaseline, type FastTrialValues } from '../../playground/trialParameterSync'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import type { ClimateTrialSave } from '../../viewers/map/useTemperatureTrialPreview'
import { useWorldParameterWorkspace } from '../world/worldParameterWorkspace'

const EbmClimateLab = lazy(() => import('../../playground/EbmClimateLab'))
const SavedClimateLab = lazy(() => import('../../playground/SavedClimateLab'))
const labLayers = ['geology', 'climate', 'civilization'] as const

type LabLayer = typeof labLayers[number]
export function MapTemperatureTrial({ labOpen, labHost, labTabsHost, civilizationHost, geologyHost, startOnGeology, startOnCivilization, closeLab, search, onResult, onTrialStart, onDiscard, onShow, onSavedError, trialSave, epsDemo, epsSource,
  fastBusy, onFastBusyChange, parametersLocked,
  viewingEps, viewingEbm, onRunEps, onUploadEps, onEpsSelected, onShowEps, onClearEps, onAdopted, referenceOnly, epsPreparing }: {
  labOpen: boolean
  labHost: HTMLElement | null
  labTabsHost: HTMLElement | null
  civilizationHost: (host: HTMLDivElement | null) => void
  geologyHost: (host: HTMLDivElement | null) => void
  startOnGeology: boolean
  startOnCivilization: boolean
  closeLab: () => void
  search: URLSearchParams
  onResult: (result: ClimateTrialResult, jobId?: string) => void
  onTrialStart: () => void
  onDiscard: () => void
  onShow: () => void
  onSavedError: () => void
  trialSave: ClimateTrialSave
  fastBusy: boolean
  onFastBusyChange: (busy: boolean) => void
  parametersLocked: boolean
  epsDemo?: OurEpsDemo
  epsSource?: EpsMapSource | null
  viewingEps: boolean
  viewingEbm: boolean
  onRunEps: (environment: EpsMapEnvironment) => void
  onUploadEps: (file: File) => Promise<void>
  onEpsSelected: (selected: boolean) => void
  onShowEps: () => void
  onClearEps: () => void
  onAdopted: () => void
  referenceOnly: boolean
  epsPreparing: boolean
}) {
  const { t } = useTranslation('playground')
  const location = useLocation()
  const browser = isStaticMode()
  const tabsId = useId()
  const layerTabsId = tabsId + '-layers'
  const [layer, setLayer] = useState<LabLayer>(startOnGeology ? 'geology' : startOnCivilization ? 'civilization' : 'climate')
  const [model, setModel] = useState<ClimateModel>('ebm')
  const saved = search.has('climateResult')
  const world = search.get('world') ?? ''
  const planet = search.get('planet') ?? ''
  const branch = search.get('branch') || null
  const workspace = useWorldParameterWorkspace()
  const editor = matchingEditor(workspace?.planetEditor, world, planet, branch)
  const baseline = trialBaseline(editor)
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
  const compositionKey = 'dreamulator-trial-gases-v1:' + storageScope
  const [gasOverrides, setGases] = useState<Composition>(() => readWorkspaceDraft<Composition>(compositionKey) ?? {})
  const mixed = Object.keys(gasOverrides).length > 0
  useEffect(() => { writeWorkspaceDraft(compositionKey, mixed ? gasOverrides : null) }, [gasOverrides, compositionKey, mixed])
  const lab = useQuery({
    queryKey: ['parameterLab', world, branch, planet, 'world'],
    queryFn: () => api.getParameterLab(world, planet, branch),
    enabled: Boolean(labOpen && world && planet && !editor && !saved),
    retry: false,
  })
  const composition = (editor?.state ?? lab.data)?.composition
  const gases = composition && Object.keys(composition).length ? applyGasChanges(composition, {
    ...editor?.draft, ...gasOverrides,
    ...(overrides.co2Ppm != null && { [carbonId]: overrides.co2Ppm / 1e6 }),
  }) : undefined
  const invalidMix = !!gases && !closed(gases)
  const reset = (keys: readonly (keyof TrialOverrides)[]) => setOverrides(values => clearTrialOverrides(values, keys))
  const sync = {
    editor, overrides, baseline, reset,
    gasOverrides: mixed ? gasOverrides : undefined,
    invalidMix, resetMix: () => setGases({}),
    change: (key: keyof TrialOverrides, value: number) =>
      setOverrides(previous => ({ ...previous, [key]: Number.isFinite(value) ? value : null })),
    show: workspace?.openEditor,
  }
  const effectiveOverrides = { ...baseline.values, ...overrides }
  const fastDefaults = inputs.data && { ...fastTrialDefaults(inputs.data), ...inputs.data.world_parameters }
  const fastParameters = fastDefaults ? applyTrialOverrides(fastDefaults, effectiveOverrides) : null
  const explicitCO2 = effectiveOverrides.co2Ppm !== undefined
  const formalSurface = surfaceFromParameters((editor?.state ?? lab.data)?.parameters ?? [])
  const formalEnvironment = epsSource?.environment && {
    ...epsSource.environment,
    forcing: { ...epsSource.environment.forcing, epsSurface: formalSurface,
      ...(composition && Object.keys(composition).length && { dryComposition: composition }) },
  }
  const worldParameters = epsSource?.worldParameters
  const worldEnvironment = formalEnvironment && (worldParameters
    ? epsTrialEnvironment(formalEnvironment, worldParameters) : formalEnvironment)
  const epsDefaults = worldEnvironment && epsTrialDefaults(worldEnvironment)
  const epsEnvironment = worldEnvironment && epsTrialEnvironment(worldEnvironment, effectiveOverrides)
  if (epsEnvironment && gases) epsEnvironment.forcing.dryComposition = gases
  const epsParameters = epsDefaults && applyTrialOverrides(epsDefaults, effectiveOverrides)
  const epsLocked = Boolean(epsDemo?.runLocked)
  useEffect(() => {
    if (epsLocked) {
      setLayer('climate')
      setModel('eps')
    }
  }, [epsLocked])
  const displayedEps = epsLocked && epsDemo?.runEnvironment ? epsTrialDefaults(epsDemo.runEnvironment) : epsParameters
  const validFast = fastParameters !== null && validClimateTrialParameters(fastParameters)
  const fastCO2 = explicitCO2 && fastParameters ? fastParameters.co2Ppm / 1e6 : inputs.data?.co2_mole_fraction
  const fastBlocker = validFast && inputs.data
    ? fastClimateBlocker(
        fastParameters.rotation_period_days, inputs.data.orbital_period_days,
        fastCO2, inputs.data.climate_input && { ...inputs.data.climate_input,
          seaLevelPressurePa: fastParameters.seaLevelPressureHpa * 100,
          co2MoleFraction: fastCO2 ?? inputs.data.climate_input.co2MoleFraction },
        fastParameters.axial_tilt_deg,
      )
    : null
  const timestepMinutes = epsLocked ? epsDemo?.runTimestepMinutes ?? epsDemo?.timestepMinutes : epsDemo?.timestepMinutes
  const epsBlocker = invalidMix ? 'eps_params' : epsEnvironment ? epsTrialBlocker(epsEnvironment, timestepMinutes) : null

  const atmosphere = (hpa: number) => gases && <>
    <AtmosphereEditor target="trial" value={{ gases, pressurePa: hpa * 100 }} disabled={invalidMix}
      onApply={recipe => {
        const changes = gasChanges(gases, recipe.gases)
        const carbon = changes[carbonId]
        delete changes[carbonId]
        setGases(previous => ({ ...previous, ...changes }))
        setOverrides(previous => ({
          ...previous,
          ...(carbon !== undefined && { co2Ppm: toPpm(carbon) }),
          ...(recipe.pressurePa !== hpa * 100 && { seaLevelPressureHpa: significant(recipe.pressurePa / 100) }),
        }))
      }} />
    {invalidMix && <p role="alert" className="text-orange-300">{t('map:atmosphere.incomplete')}</p>}
  </>
  const fastFields = [...spinTrialFields, ...epsTrialFields.atmosphere]
  const fastEdited = mixed || fastFields.some(({ key }) => overrides[key] !== undefined)
  const fastSettings = (run?: FastTrialValues) => fastParameters && <ClimateTrialSettings
    locked={fastBusy || run ? 'fast' : undefined}
    onReset={fastEdited ? () => { reset(fastFields.map(field => field.key)); setGases({}) } : undefined}>
    <TrialSettingGroup name="orbit">
      <TrialParameterFields fields={spinTrialFields} values={run ?? fastParameters} defaults={fastDefaults}
        sync={fastBusy || run ? undefined : sync} />
    </TrialSettingGroup>
    <TrialSettingGroup name="atmosphere">
      <TrialParameterFields fields={epsTrialFields.atmosphere} values={run ?? fastParameters} defaults={fastDefaults}
        sync={fastBusy || run ? undefined : sync} />
      {!run && !fastBusy && atmosphere(fastParameters.seaLevelPressureHpa)}
      {fastCO2 == null && <p className="text-amber-200">{t('ebm.model.fast.missingCo2')}</p>}
    </TrialSettingGroup>
  </ClimateTrialSettings>

  const epsSettings = epsDemo && <ClimateTrialSettings locked={epsLocked ? 'eps' : undefined}
    onReset={epsDemo.options.modified || mixed || Object.values(epsTrialFields).some(fields => fields.some(({ key }) => overrides[key] !== undefined))
      || epsDemo.resolution !== defaultStockSpectralResolution || epsDemo.timestepMinutes !== defaultStockMapTimestepMinutes ? () => {
        setOverrides({})
        setGases({})
        epsDemo.options.reset()
        epsDemo.setResolution(defaultStockSpectralResolution)
        epsDemo.setTimestepMinutes(defaultStockMapTimestepMinutes)
      } : undefined}>
    <TrialSettingGroup name="model">
      <EpsResolutionPicker value={epsLocked ? epsDemo.runResolution ?? epsDemo.resolution : epsDemo.resolution} onChange={epsDemo.setResolution} />
      <EpsTimestepPicker value={timestepMinutes ?? defaultStockMapTimestepMinutes} onChange={epsDemo.setTimestepMinutes} />
    </TrialSettingGroup>
    {displayedEps && (['planet', 'star', 'orbit', 'atmosphere', 'surface', 'advancedSurface'] as const).map(name => (
      <TrialSettingGroup key={name} name={name}>
        <TrialParameterFields fields={epsTrialFields[name]} values={displayedEps} defaults={epsDefaults ?? undefined}
          sync={epsLocked ? undefined : { ...sync, invalidSurface: !orderedAlbedos(displayedEps) }} />
        {name === 'advancedSurface' && !orderedAlbedos(displayedEps) &&
          <p role="alert" className="text-orange-300">{t('map:epsSurface.order')}</p>}
        {name === 'atmosphere' && !epsLocked && atmosphere(displayedEps.seaLevelPressureHpa)}
        {name === 'atmosphere' && (epsLocked ? epsDemo.runEnvironment : epsEnvironment)?.forcing.co2AssumedZero &&
          <p className="text-amber-200">{t('ebm.model.eps.missingCo2')}</p>}
      </TrialSettingGroup>
    ))}
  </ClimateTrialSettings>

  const climatePanels = {
    ebm: <Suspense fallback={<LabRunSection>
      <LabStartButton disabled />
      <p role="status" className="text-xs text-gray-400">{t('ebm.readingInputs')}</p>
    </LabRunSection>}>
      {saved ? <>
        <LabRunSection><LabStartButton disabled title={t('workspace.savedTrialInputHint')} /></LabRunSection>
        <SavedClimateLab search={search} onResult={onResult} onShow={onShow} onError={onSavedError} />
      </> : <EbmClimateLab search={search} open={labOpen && layer === 'climate' && model === 'ebm'} onResult={onResult}
        onTrialStart={onTrialStart} onDiscard={onDiscard} onShow={onShow} onBusyChange={onFastBusyChange}
        inputs={inputs} blocker={fastBlocker} parameters={invalidMix ? null : fastParameters} explicitCO2={explicitCO2} save={trialSave}
        onAdopted={onAdopted} viewing={viewingEbm}
        settings={fastSettings} />}
    </Suspense>,
    eps: epsDemo ? <EpsRunBar trial={epsDemo} inputReady={Boolean(epsSource?.read && epsEnvironment && !lab.isLoading)}
      inputBlocker={epsBlocker}
      settings={epsSettings}
      adoption={<EpsClimateAdoption world={world} planet={planet} branch={branch} trial={epsDemo}
        environment={formalEnvironment} onAdopted={onAdopted}
        onShow={!viewingEps && epsDemo.result ? onShowEps : undefined} />}
      onRun={() => { if (epsEnvironment && !epsBlocker) onRunEps(epsEnvironment) }}
      onUpload={onUploadEps} onClear={onClearEps} />
      : <LabRunSection>
        <LabStartButton disabled />
        <p role="status" className="text-xs text-gray-400">{t(epsPreparing ? 'ebm.readingInputs' : 'epsPreview.world.inputUnavailable')}</p>
      </LabRunSection>,
    epsPlus: <LabRunSection><LabStartButton disabled /></LabRunSection>,
  }
  const layerPanels: Record<LabLayer, ReactNode> = {
    // The active map owns the mesh, point picking and short-lived scenario.
    civilization: layer === 'civilization' && <div ref={civilizationHost} />,
    geology: layer === 'geology' && <div ref={geologyHost} />,
    climate: <>
      <p className="text-xs text-gray-300">{t('workspace.labHelp')}</p>
      <ClimateModelPicker id={tabsId} value={model} onChange={next => {
        setModel(next)
        onEpsSelected(next === 'eps')
      }} disabled={parametersLocked} />
      <div className="grid min-h-8 text-xs leading-4 text-gray-300">
        {climateModels.map(option => <p key={option} id={`${tabsId}-intro-${option}`}
          aria-hidden={model !== option} className={`col-start-1 row-start-1 ${model !== option ? 'invisible' : ''}`}>
          {option === 'eps' && <span className="mr-1.5 font-medium text-amber-200">{t('workspace.epsExperimental')}</span>}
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
      <LabTabs id={layerTabsId} label={t('workspace.layers')} options={layerOptions} value={layer} onChange={setLayer} disabled={parametersLocked}
        more={{ label: t('workspace.more'), title: t('workspace.moreLayers') }} />
    </div>, labTabsHost)}
    {labHost && createPortal(<div onKeyDown={closeOnEscape}>
      {labLayers.map(option =>
        <section key={option} role="tabpanel" id={`${layerTabsId}-panel-${option}`}
          aria-labelledby={`${layerTabsId}-tab-${option}`} hidden={layer !== option} tabIndex={0}
          className="space-y-2 focus-visible:outline focus-visible:outline-neon-cyan">
          {layerPanels[option]}
        </section>
      )}
    </div>, labHost)}
  </>
}
