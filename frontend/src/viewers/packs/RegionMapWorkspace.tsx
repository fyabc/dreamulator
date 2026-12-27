import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../../components/AtlasIcon'
import { CleanModeButton, CleanModeExitButton } from '../../components/map/CleanModeControls'
import { inspectorDesktopPane, MapInspectorBody, MapInspectorPane } from '../../components/map/MapInspectorFields'
import { MapLayerDrawer, MapWorkbenchToolbar } from '../../components/map/MapWorkbenchToolbar'
import { MapPanelExpandButtons, MapPanelHeader } from '../../components/map/MapPanelCollapse'

interface Props {
  children: ReactNode
  backTo: string
  backLabel: string
  backRef?: Ref<HTMLAnchorElement>
  /** Toolbar title; defaults to the region map prompt. */
  title?: string
  subtitle?: string
  layers?: ReactNode
  tools?: ReactNode
  /** Repository controls shown in the toolbar's region slot (prepare conditioning, open repository). */
  repositoryControls?: ReactNode
  /** Elevation source chip next to the title, as on the global map. */
  layerSource?: ReactNode
  regionTools?: ReactNode
  canRefine?: boolean
  status?: ReactNode
  inspector?: ReactNode
  onClearPoint?: () => void
  /** Repository inspector floating over the map, toggled from the toolbar. */
  repoOverlay?: ReactNode
  /** Show the toolbar controls directly in the bar instead of the dropdown. */
  inlineTools?: boolean
}

const toolPanelId = 'region-work-panel'

export default function RegionMapWorkspace({ children, layers, tools, repositoryControls, layerSource, regionTools, canRefine = true, status, inspector, onClearPoint, repoOverlay, inlineTools, title }: Props) {
  const { t } = useTranslation('map')
  const [searchParams, setSearchParams] = useSearchParams()
  const cleanMode = searchParams.get('clean') === '1'
  const setCleanMode = useCallback((v: boolean) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (v) next.set('clean', '1')
      else next.delete('clean')
      return next
    }, { replace: true })
  }, [setSearchParams])
  useEffect(() => {
    if (!cleanMode) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setCleanMode(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cleanMode, setCleanMode])
  const [layersOpen, setLayersOpen] = useState(false)
  // The region panel starts expanded like the global map's default; its collapse
  // state is remembered per workspace, not shared with the global map.
  const [leftPanelCollapsed, setLeftPanelCollapsed] = useState(
    () => localStorage.getItem('dreamulator-region-left-panel') === '1',
  )
  useEffect(() => {
    try { localStorage.setItem('dreamulator-region-left-panel', leftPanelCollapsed ? '1' : '0') } catch { return }
  }, [leftPanelCollapsed])
  // The inspector collapses like the global map's right pane, remembered per workspace.
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(
    () => localStorage.getItem('dreamulator-region-right-panel') === '1',
  )
  useEffect(() => {
    try { localStorage.setItem('dreamulator-region-right-panel', rightPanelCollapsed ? '1' : '0') } catch { return }
  }, [rightPanelCollapsed])
  const [toolsOpen, setToolsOpen] = useState(false)
  const closeButton = useRef<HTMLButtonElement>(null)
  const toolsButton = useRef<HTMLButtonElement>(null)
  const toolsLabel = t(canRefine ? 'packs.entry.refineTerrain' : 'packs.entry.elevationExport')
  useEffect(() => { if (toolsOpen) closeButton.current?.focus() }, [toolsOpen])
  const closeTools = () => {
    setToolsOpen(false)
    toolsButton.current?.focus()
  }
  return (
    <div className={cleanMode
      ? 'fixed inset-0 z-40 flex flex-col bg-[#030308]'
      : 'atlas-workbench flex flex-col [&_[data-layer-source]]:max-w-full [&_[data-layer-source]]:flex-wrap'}>
      {!cleanMode && (
      <MapWorkbenchToolbar view="region" title={title ?? t('packs.pickPrompt')}
        layersOpen={layersOpen}
        inlineTools={inlineTools}
        regionControls={repositoryControls} layerSource={layerSource}
        panelControls={regionTools && (
          <button ref={toolsButton} type="button" aria-controls={toolPanelId} aria-expanded={toolsOpen}
            aria-label={toolsLabel} title={toolsLabel}
            data-tutorial-anchor={canRefine ? 'regionTools' : undefined}
            onClick={() => { setLayersOpen(false); if (toolsOpen) closeTools(); else setToolsOpen(true) }}
            className="atlas-tool-button min-h-11 gap-1.5 px-2.5 text-xs focus-visible:outline focus-visible:outline-neon-cyan aria-expanded:!border-neon-cyan/60 aria-expanded:!text-neon-cyan lg:min-h-9">
            <AtlasIcon name="play" className="size-4" />
            <span className="hidden sm:inline">{toolsLabel}</span>
          </button>
        )}
        onToggleLayers={layers ? () => { setToolsOpen(false); setLayersOpen(open => !open) } : undefined}>
        {tools}
      </MapWorkbenchToolbar>
      )}
      <div className="relative isolate flex min-h-0 flex-1">
        {!cleanMode && layers && !leftPanelCollapsed && (
          <div data-tutorial-anchor="layerPanel" className="hidden w-48 shrink-0 overflow-y-auto border-r border-space-border bg-space-panel lg:block">
            <MapPanelHeader side="left" onCollapse={() => setLeftPanelCollapsed(true)} />
            <div className="space-y-4 p-3">{layers}</div>
          </div>
        )}
        <div className="lg:hidden">
          {!cleanMode && layers && <MapLayerDrawer open={layersOpen} onClose={() => setLayersOpen(false)}>
            {layers}
          </MapLayerDrawer>}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="relative isolate min-h-0 flex-1 overflow-hidden">
            {children}
            {!cleanMode && (layers || inspector) && (
              <div className="pointer-events-none absolute inset-0 z-[460] [&_button]:pointer-events-auto">
                <MapPanelExpandButtons leftCollapsed={leftPanelCollapsed} rightCollapsed={rightPanelCollapsed}
                  onExpandLeft={() => setLeftPanelCollapsed(false)} onExpandRight={() => setRightPanelCollapsed(false)} />
              </div>
            )}
            {!cleanMode && repoOverlay && (
              <div className="absolute right-3 top-3 z-[460] max-h-[calc(100%-1.5rem)] w-80 max-w-[92%] overflow-y-auto rounded-lg border border-space-border bg-space-panel/95 p-2.5 shadow-xl">
                {repoOverlay}
              </div>
            )}
            {!cleanMode && (
              <div className="absolute bottom-3 right-3 z-[450]">
                <CleanModeButton onEnter={() => setCleanMode(true)} />
              </div>
            )}
          </div>
        </div>
        {!cleanMode && inspector && !rightPanelCollapsed && <MapInspectorPane labelledBy={t('packs.probeTitle')} panelRef={element => { if (element) element.inert = toolsOpen }}
          header={<MapPanelHeader side="right" onCollapse={() => setRightPanelCollapsed(true)} />}
          className={`${onClearPoint && !toolsOpen ? 'max-lg:flex' : 'max-lg:hidden'} ${inspectorDesktopPane} lg:flex
            max-lg:absolute max-lg:inset-x-3 max-lg:bottom-3 max-lg:z-30 max-lg:max-h-[55%] max-lg:w-auto max-lg:rounded max-lg:border max-lg:bg-space-panel`}>
          <MapInspectorBody detailsLabel={t('packs.probeTitle')} details={inspector} onClose={onClearPoint} />
        </MapInspectorPane>}
        {!cleanMode && regionTools && <>
          {toolsOpen && <div className="absolute inset-0 z-40 bg-black/45 lg:hidden" onClick={closeTools} />}
          <aside hidden={!toolsOpen} id={toolPanelId} aria-labelledby="region-panel-title"
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); closeTools() } }}
            className="absolute inset-y-0 right-0 z-50 w-[24rem] max-w-[92%] overflow-y-auto border-l border-space-border bg-space-panel shadow-xl">
            <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-space-border bg-space-panel px-4 py-2">
              <h2 id="region-panel-title" className="text-sm font-semibold text-gray-200">{toolsLabel}</h2>
              <button ref={closeButton} type="button" aria-label={t('packs.entry.closeTools')} title={t('packs.entry.closeTools')}
                className="rounded border border-space-border px-2 py-1 text-xs text-gray-300 hover:bg-space-surface hover:text-gray-100" onClick={closeTools}>
                {t('workbench.collapseLab')}
              </button>
            </div>
            <div className="space-y-3 p-4 text-xs text-gray-400">{regionTools}</div>
          </aside>
        </>}
      </div>
      {!cleanMode && status && <div className="flex shrink-0 items-stretch border-t border-space-border bg-space-panel">
        <div className="flex min-w-0 flex-1 [&>*]:w-full">{status}</div>
      </div>}
      {cleanMode && <CleanModeExitButton onExit={() => setCleanMode(false)} />}
    </div>
  )
}
