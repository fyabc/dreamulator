import { useEffect, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import ParameterLab from './ParameterLab'
import { trialPaneContent } from './MapInspectorFields'
import type { MapLabPanel } from '../../viewers/map/useTemperatureTrialPreview'

export const parameterPanelId = 'map-parameter-lab'
export const parameterButtonId = 'map-parameter-lab-button'

export function MapParameterLab({ open, onClose, world, planet, branch, openBuild, climateLab, panel, onPanel, onDraftCount }: {
  open: boolean
  onClose: () => void
  world?: string
  planet?: string
  branch: string | null
  openBuild?: () => void
  climateLab?: ReactNode
  panel: MapLabPanel
  onPanel: (panel: MapLabPanel) => void
  onDraftCount: (count: number) => void
}) {
  const { t } = useTranslation('map')
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (open) closeButton.current?.focus({ preventScroll: true })
  }, [open])

  if (!world || !planet) return null
  return (
    <section id={parameterPanelId} hidden={!open} aria-labelledby={`${parameterPanelId}-title`}
      className={`${open ? 'flex' : 'hidden'} ${trialPaneContent}`}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}>
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-space-border px-3 py-1">
        <h2 id={`${parameterPanelId}-title`} className="whitespace-nowrap text-xs font-semibold text-gray-100">{t('parameterLab.title')}</h2>
        <button ref={closeButton} type="button" onClick={onClose} className="atlas-tool-button text-xs">{t('parameterLab.close', { defaultValue: '收起' })}</button>
      </header>
      <div role="group" aria-label={t('parameterLab.title')}
        className="mx-3 mt-2 grid shrink-0 grid-cols-2 gap-0.5 rounded border border-space-border bg-space-bg p-0.5">
        {(['parameters', 'climate'] as const).map(item => <button key={item} type="button" aria-pressed={panel === item}
          onClick={() => onPanel(item)} className={`min-h-9 rounded px-1 text-xs focus-visible:outline focus-visible:outline-neon-cyan ${
            panel === item ? 'bg-space-surface font-semibold text-neon-cyan' : 'text-gray-300 hover:bg-space-surface'}`}>
          {t(item === 'parameters' ? 'parameterLab.worldTab' : 'parameterLab.climateTab')}
        </button>)}
      </div>
      <div hidden={panel !== 'parameters'} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 pt-2">
        <ParameterLab world={world} planet={planet} branch={branch} openBuild={openBuild} onDraftCount={onDraftCount} />
      </div>
      <div hidden={panel !== 'climate'} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 pt-2">
        {climateLab}
      </div>
    </section>
  )
}
