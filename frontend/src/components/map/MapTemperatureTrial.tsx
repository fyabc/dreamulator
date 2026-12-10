import { lazy, Suspense, useEffect, useRef, useState } from 'react'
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
import { EpsTrialControls } from './OurEpsDemo'
import { trialPaneContent } from './MapInspectorFields'
import { ClimateModelPicker } from '../../playground/ClimateModelPicker'

const EbmClimateLab = lazy(() => import('../../playground/EbmClimateLab'))
const SavedClimateLab = lazy(() => import('../../playground/SavedClimateLab'))
export const trialPanelId = 'map-climate-trial'
export const trialButtonId = 'map-climate-trial-button'

export function MapTemperatureTrial({ open, onClose, search, onResult, onShow, onSavedError, epsDemo, epsSource, onRunEps, onRestoreEps, referenceOnly, embedded = false }: {
  open: boolean
  onClose: () => void
  search: URLSearchParams
  onResult: (result: ClimateTrialResult) => void
  onShow: () => void
  onSavedError: () => void
  epsDemo?: OurEpsDemo
  epsSource?: EpsMapSource | null
  onRunEps: (parameters: ClimateTrialParameters) => void
  onRestoreEps: () => void
  referenceOnly: boolean
  embedded?: boolean
}) {
  const { t } = useTranslation('playground')
  const location = useLocation()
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
  const [overrides, setOverrides] = useState<Partial<ClimateTrialParameters>>({})
  const epsForcing = epsSource?.forcing
  const defaults = inputs.data ?? (epsForcing && {
    axial_tilt_deg: epsForcing.obliquityDeg, rotation_period_days: epsForcing.rotationPeriodDays,
  })
  const parameters = defaults ? {
    axial_tilt_deg: overrides.axial_tilt_deg ?? defaults.axial_tilt_deg,
    rotation_period_days: overrides.rotation_period_days ?? defaults.rotation_period_days,
  } : null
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
  const settings = (disabled: boolean) => {
    const activeForcing = disabled ? epsDemo?.forcing : null
    const values = activeForcing ? {
      axial_tilt_deg: activeForcing.obliquityDeg, rotation_period_days: activeForcing.rotationPeriodDays,
    } : parameters
    return values && <TrialParameters values={values} disabled={disabled}
      onChange={(key, value) => setOverrides(previous => ({ ...previous, [key]: value }))} />
  }
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (open) closeButton.current?.focus({ preventScroll: true })
  }, [open])

  const content = referenceOnly
    ? <p role="status" className="text-xs leading-relaxed text-gray-300">{t('ebm.error.reference_anchor')}</p>
    : <>
    {(!saved || epsDemo) && <div className="mb-3">
      <ClimateModelPicker value={model} fastBlocker={fastBlocker} epsBlocker={epsBlocker}
        epsAvailable={Boolean(epsDemo)} onChange={value => {
        if (value === 'ebm') epsDemo?.exit()
        setModel(value)
      }} />
    </div>}
    {model === 'eps' && epsDemo && <EpsTrialControls trial={epsDemo} inputReady={Boolean(epsSource?.read)}
      inputBlocker={parameters && !valid ? 'params' : epsBlocker} co2AssumedZero={epsForcing?.co2AssumedZero}
      settings={settings} onRun={() => { if (valid) onRunEps(parameters) }} onRestore={onRestoreEps} />}
    <div hidden={model === 'eps'}>
      {import.meta.env.DEV && import.meta.env.VITE_EPS_LIVE_PREVIEW === '1' && !isStaticMode() && !saved &&
        <Link to="/dev/eps" state={{ backTo: location.pathname + location.search }} className="atlas-tool-button mb-3 text-xs">
          {t('epsPreview.open')}
        </Link>}
      <Suspense fallback={<p role="status" className="text-xs text-gray-400">{t('ebm.readingInputs')}</p>}>
        {saved ? <SavedClimateLab search={search} onResult={onResult} onShow={onShow} onError={onSavedError} />
          : <EbmClimateLab search={search} open={open && model === 'ebm'} onResult={onResult} onShow={onShow}
              inputs={inputs} blocker={fastBlocker} parameters={parameters} settings={model === 'ebm' ? settings : undefined} />}
      </Suspense>
    </div>
  </>
  if (embedded) return content

  return (
    <section id={trialPanelId} hidden={!open} aria-labelledby={`${trialPanelId}-title`}
      className={`${open ? 'flex' : 'hidden'} ${trialPaneContent}`}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}>
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-space-border px-3 py-1">
        <h2 id={`${trialPanelId}-title`} className="text-sm font-semibold text-gray-100">
          {t(saved ? 'ebm.saved.title' : 'map:parameterLab.browserTitle')}
        </h2>
        <button ref={closeButton} type="button" onClick={onClose} className="atlas-tool-button text-xs">{t('trial.collapse')}</button>
      </header>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-3 pb-3 pt-2">{content}</div>
    </section>
  )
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
