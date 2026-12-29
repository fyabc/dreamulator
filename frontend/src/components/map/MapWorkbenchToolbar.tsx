import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import AtlasIcon from '../AtlasIcon'
import MapHelpLink from './MapHelpLink'
import { climateLabButtonId, climateLabPanelId } from '../world/worldParameterWorkspace'

export const layerPanelId = 'map-layer-panel'
const layerButtonId = 'map-layer-button'
export const mapLayerDesktopWidth = 'lg:w-56'

/** Bodies a map can show; the title becomes a body switch whenever one is known. */
export interface MapBodyMenu {
  planets: string[]
  selected: string
  nameOf: (id: string) => string
  onSelect: (id: string) => void
}

export function MapWorkbenchToolbar({ title, subtitle, view, bodies, backTo, backLabel, backRef, contextControls, switchTo, timeControls, regionControls, panelControls, climateLab, layersOpen, onToggleLayers, layerSource, children }: {
  title: string
  subtitle?: string
  view: 'map' | 'globe' | 'region' | 'explore'
  bodies?: MapBodyMenu
  backTo?: string
  backLabel?: string
  backRef?: Ref<HTMLAnchorElement>
  contextControls?: ReactNode
  switchTo?: string
  timeControls?: ReactNode
  regionControls?: ReactNode
  panelControls?: ReactNode
  climateLab?: { open: boolean; toggle: () => void }
  layersOpen: boolean
  onToggleLayers?: () => void
  layerSource?: ReactNode
  children?: ReactNode
}) {
  const { t } = useTranslation('map')
  const inlineTools = view === 'explore'
  const globalMap = view === 'map' || view === 'globe'
  const tools = useRef<HTMLDetailsElement>(null)
  const toolsButton = useRef<HTMLElement>(null)
  const backText = backLabel ?? t('action.back')
  const labLabel = t('workbench.lab')

  const inlineSlot = useRef<HTMLDivElement>(null)
  const [mobileTools, setMobileTools] = useState(false)
  // Keep the portal target stable across rotation so open imports retain their
  // file and preview. Only the container moves between the two empty slots.
  const [toolRoot] = useState(() => {
    const root = document.createElement('div')
    root.className = 'contents'
    return root
  })
  useLayoutEffect(() => {
    const slot = inlineSlot.current
    if (!slot) return
    const phone = document.getElementById('mobile-map-tools')
    const narrow = window.matchMedia('(width < 640px)')
    const sync = () => {
      const target = narrow.matches && phone ? phone : slot
      target.appendChild(toolRoot)
      setMobileTools(target === phone)
    }
    sync()
    narrow.addEventListener('change', sync)
    return () => {
      narrow.removeEventListener('change', sync)
      toolRoot.remove()
    }
  }, [view, toolRoot])

  useEffect(() => {
    if (!mobileTools) return
    const dismiss = (event: PointerEvent) => {
      const menu = tools.current
      const target = event.target
      if (!menu?.open || !(target instanceof Element) || target.closest('[role="dialog"]')) return
      if (!menu.contains(target)) menu.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [mobileTools])

  const toolGroup = (
    <div className="atlas-map-tools col-start-2 row-start-1 flex items-center justify-end gap-1.5 xl:col-start-3 lg:gap-2">
      {panelControls}
      {onToggleLayers && <button data-tutorial-anchor="openLayers" id={layerButtonId} type="button" aria-expanded={layersOpen} aria-controls={layersOpen ? layerPanelId : undefined}
        className="atlas-tool-button text-sm lg:hidden" onClick={onToggleLayers}>
        <AtlasIcon name="layers" className="size-4" /> <span>{t('workbench.layers')}</span>
      </button>}
      {inlineTools && children}
      {((children && !inlineTools) || bodies) && <details ref={tools} className={`group relative${children && !inlineTools ? '' : ' sm:hidden'}`} onKeyDown={(event) => {
        if (event.key !== 'Escape' || !tools.current?.open || !event.currentTarget.contains(event.target as Node)) return
        event.preventDefault()
        tools.current.open = false
        toolsButton.current?.focus()
      }}>
        <summary data-tutorial-anchor="mapTools" ref={toolsButton} className="atlas-tool-button cursor-pointer list-none text-sm"
          aria-label={t('workbench.tools')} title={t('workbench.tools')}>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" className="size-4 group-open:rotate-180">
            <path d="m6 9 6 6 6-6" />
          </svg>
          <span className="hidden 2xl:inline">{t('workbench.tools')}</span>
        </summary>
        <div className="absolute right-0 top-full mt-2 flex max-h-[55dvh] w-64 max-w-[calc(100vw-1.5rem)] flex-col gap-2 overflow-y-auto rounded border border-space-border bg-space-panel p-3 shadow-lg">
          {/* The title switch is hidden below sm, so narrow screens switch
              bodies from here instead. */}
          {bodies && <div className="sm:hidden"><MapBodySelector {...bodies} /></div>}
          {children}
        </div>
      </details>}
      <MapHelpLink section={{ region: 'packs', explore: 'explore-controls', map: 'map-controls', globe: 'globe-viewer' }[view]}
        label={t(view === 'region' ? 'packs.help' : view === 'explore' ? 'explore.help' : 'control.helpButton')} />
    </div>
  )

  return (
    <header data-mobile-tools={mobileTools ? '' : undefined} data-climate-lab-open={climateLab?.open ? '' : undefined}
      className="atlas-map-toolbar relative z-30 grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 border-b border-space-border bg-space-bar px-2 py-1.5 lg:gap-3 lg:px-4 lg:py-2 xl:grid-cols-[auto_minmax(0,1fr)_auto]">
      <div className="atlas-map-heading flex min-w-0 items-center gap-2 xl:max-w-64">
        {backTo && (
          <Link ref={backRef} to={backTo} className="atlas-map-back inline-flex size-11 shrink-0 items-center justify-center rounded text-gray-300 hover:bg-space-surface"
            aria-label={backText} title={backText}><AtlasIcon name="back" /></Link>
        )}
        <div className="min-w-0">
          {bodies
            ? <h1 className="hidden min-w-0 sm:block" aria-label={title}><MapTitleSelect {...bodies} /></h1>
            : <h1 className="hidden truncate text-lg font-semibold text-gray-100 sm:block" title={title}>{title}</h1>}
          {(subtitle || globalMap) && <p className="hidden truncate text-xs text-gray-400 lg:block">
            {subtitle ?? t(view === 'map' ? 'title.viewer' : 'title.globe')}
          </p>}
        </div>
        {contextControls}
      </div>
      {(switchTo || regionControls || climateLab || layerSource) && (
        <div className="atlas-map-view-controls col-span-2 col-start-1 row-start-2 flex min-w-0 flex-wrap items-center justify-end gap-1.5 lg:gap-2 xl:col-span-1 xl:col-start-2 xl:row-start-1">
          {layerSource && <div className="atlas-map-source mr-auto min-w-0 empty:hidden">{layerSource}</div>}
          <div className="atlas-map-view-selectors contents">
            {timeControls}
            {switchTo && <nav aria-label={t('workbench.views')} data-tutorial-anchor="switchView" className="atlas-segmented">
              {(['map', 'globe'] as const).map((item) => {
                const label = t(item === 'map' ? 'workbench.flat' : 'workbench.globe')
                const dimension = item === 'map' ? '2D' : '3D'
                const contents = <>{label} <span className="atlas-dimension max-[375px]:sr-only font-mono text-[10px]">{dimension}</span></>
                return view === item
                  ? <span key={item} aria-current="page" className="atlas-segment">{contents}</span>
                  : <Link key={item} to={switchTo} className="atlas-segment">{contents}</Link>
              })}
            </nav>}
          </div>
          {regionControls}
          {climateLab && <button id={climateLabButtonId} type="button" data-tutorial-anchor="climate"
            aria-label={labLabel} title={labLabel} aria-expanded={climateLab.open}
            aria-controls={climateLabPanelId} onClick={climateLab.toggle}
            className="atlas-tool-button size-11 p-0 focus-visible:outline focus-visible:outline-neon-cyan lg:size-9">
            <AtlasIcon name="flask" className="size-4" />
          </button>}
        </div>
      )}
      {!globalMap ? toolGroup : <div ref={inlineSlot} className="contents">
        {createPortal(toolGroup, toolRoot)}
      </div>}
    </header>
  )
}

/** The map title doubles as a body switch: a native select whose option list
 *  matches every other dropdown, restyled into a page title while closed
 *  (see `.map-title-select`). */
function MapTitleSelect({ planets, selected, nameOf, onSelect }: MapBodyMenu) {
  const { t } = useTranslation('map')
  return (
    <label className="group -mx-1 hidden min-w-0 items-center gap-1 sm:flex">
      <select value={selected} onChange={(event) => onSelect(event.target.value)} aria-label={t('workbench.switchBody')}
        title={`${nameOf(selected)} · ${t('workbench.switchBodyHint')}`}
        className="map-title-select min-w-0 max-w-full cursor-pointer truncate rounded border-0 bg-transparent px-1 text-gray-100 hover:bg-space-surface hover:text-white focus-visible:outline focus-visible:outline-neon-cyan">
        {planets.map((id) => <option key={id} value={id}>{nameOf(id)}</option>)}
      </select>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
        strokeLinecap="round" strokeLinejoin="round" className="size-4 shrink-0 text-gray-400 group-hover:text-gray-200">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </label>
  )
}

export function MapBodySelector({ planets, selected, nameOf, onSelect }: {
  planets: string[]; selected: string; nameOf: (id: string) => string; onSelect: (id: string) => void
}) {
  const { t } = useTranslation('map')
  return <label className="block space-y-1 min-w-0">
    <span className="text-[11px] text-gray-500">{t('workbench.body')}</span>
    <select value={selected} onChange={event => onSelect(event.target.value)}
      className="w-full min-w-0 bg-space-bg border border-space-border rounded-lg px-2 py-1 text-xs text-white focus:outline-none focus:border-neon-cyan transition-colors">
      {planets.map(id => <option key={id} value={id}>{nameOf(id)}</option>)}
    </select>
  </label>
}

export function MapLayerDrawer({ onClose, children, persistent = false, open = true }: {
  onClose: () => void; children: ReactNode; persistent?: boolean; open?: boolean
}) {
  const { t } = useTranslation('map')
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (open) closeButton.current?.focus() }, [open])
  const close = () => {
    onClose()
    document.getElementById(layerButtonId)?.focus()
  }

  return (
    <>
      {open && <div className={`absolute inset-0 z-40 bg-black/50 ${persistent ? 'lg:hidden' : ''}`} onClick={close} />}
      <aside id={layerPanelId} data-tutorial-anchor="layerPanel" aria-label={t('label.layerSettings')}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !open || !closeButton.current?.getClientRects().length) return
          event.preventDefault()
          close()
        }} className={`${open ? 'block' : 'hidden'} absolute inset-y-0 left-0 z-50 w-64 max-w-[85%] space-y-4 overflow-y-auto border-r border-space-border bg-space-panel p-3 shadow-xl ${persistent ? `lg:static lg:z-auto lg:block lg:shrink-0 lg:shadow-none ${mapLayerDesktopWidth}` : ''}`}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-200">{t('label.layerSettings')}</h2>
          <button ref={closeButton} type="button" data-tutorial-anchor="closeLayers" aria-label={t('workbench.closeLayers')} onClick={close}
            className={`inline-flex size-11 items-center justify-center rounded text-gray-300 hover:bg-space-surface ${persistent ? 'lg:hidden' : ''}`}>
            <AtlasIcon name="close" className="size-4" />
          </button>
        </div>
        {children}
      </aside>
    </>
  )
}
