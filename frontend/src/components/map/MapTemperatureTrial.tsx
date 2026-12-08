import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { isStaticMode } from '../../api/mode'
import { api } from '../../api/client'
import { fastClimateBlocker } from '../../api/climateSupport'
import { climateTrialOptionsKey } from '../../api/climateTrials'
import type { ClimateTrialForcing, ClimateTrialResult } from '../../api/climateTrials'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { EpsTrialControls } from './OurEpsDemo'
import { trialPaneContent } from './MapInspectorFields'
import { ClimateModelPicker } from '../../playground/ClimateModelPicker'

const EbmClimateLab = lazy(() => import('../../playground/EbmClimateLab'))
const SavedClimateLab = lazy(() => import('../../playground/SavedClimateLab'))
export const trialPanelId = 'map-climate-trial'
export const trialButtonId = 'map-climate-trial-button'

export function MapTemperatureTrial({ open, onClose, search, onResult, onShow, onSavedError, epsDemo, epsSourceReady, epsBlocker, epsCo2AssumedZero, onRunEps, referenceOnly, embedded = false }: {
  open: boolean
  onClose: () => void
  search: URLSearchParams
  onResult: (result: ClimateTrialResult) => void
  onShow: () => void
  onSavedError: () => void
  epsDemo?: OurEpsDemo
  epsSourceReady: boolean
  epsBlocker?: string | null
  epsCo2AssumedZero?: true
  onRunEps: () => void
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
  const [overrides, setOverrides] = useState<Partial<ClimateTrialForcing>>({})
  const fastBlocker = inputs.data ? fastClimateBlocker(
    overrides.rotation_period_days ?? inputs.data.rotation_period_days,
    inputs.data.orbital_period_days, inputs.data.co2_mole_fraction,
  ) : null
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
    {model === 'eps' && epsDemo && <EpsTrialControls trial={epsDemo} inputReady={epsSourceReady}
      inputBlocker={epsBlocker} co2AssumedZero={epsCo2AssumedZero} onRun={onRunEps} />}
    <div hidden={model === 'eps'}>
      {import.meta.env.DEV && import.meta.env.VITE_EPS_LIVE_PREVIEW === '1' && !isStaticMode() && !saved &&
        <Link to="/dev/eps" state={{ backTo: location.pathname + location.search }} className="atlas-tool-button mb-3 text-xs">
          {t('epsPreview.open')}
        </Link>}
      <Suspense fallback={<p role="status" className="text-xs text-gray-400">{t('ebm.readingInputs')}</p>}>
        {saved ? <SavedClimateLab search={search} onResult={onResult} onShow={onShow} onError={onSavedError} />
          : <EbmClimateLab search={search} open={open && model === 'ebm'} onResult={onResult} onShow={onShow}
              inputs={inputs} blocker={fastBlocker} overrides={overrides} setOverrides={setOverrides} />}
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
