import { queryKey as stellarKey } from '../stellar/queries'
import { reconcileBodies } from '../stellar/structure'
import { useState, useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, Outlet, useLocation, useMatch, useSearchParams } from 'react-router-dom'
import ErrorBoundary from './ErrorBoundary'
import AtlasIcon from './AtlasIcon'
import Sidebar, { AppBrand } from './Sidebar'
import { useSidebarPreference } from './useSidebarPreference'
import SettingsDrawer from './SettingsDrawer'
import WorkflowTutorial from '../tutorial/WorkflowTutorial'
import BrowserBuildNotice from './world/BrowserBuildNotice'
import { useWorldLinkNotice } from './world/useWorldLinkNotice'
import WorldContext from './world/WorldContext'
import { useWorldScope } from './world/useWorldScope'
import { WorldParameterEditor } from './world/WorldParameterEditor'
import { WorldWorkspacePane } from './world/WorldWorkspacePane'
import { WorldParameterContext, climateLabButtonId, climateLabPanelId, worldParametersButtonId,
  type PlanetEditorLink, type WorkspaceDraft, type WorldParameterSection } from './world/worldParameterWorkspace'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../utils/workspaceDraftStorage'
import { isStaticMode } from '../api/mode'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { worldParametersKey } from '../api/worldParameters'

const climateLayers = new Set(['temperature', 'precipitation', 'pressure', 'slp', 'koppen', 'ucc', 'winds', 'currents'])
const draftCountsKey = 'dreamulator-parameter-workspace-draft-counts-v1'

export default function Layout() {
  const { pathname } = useLocation()
  const { t } = useTranslation()
  const route = useWorldScope()
  const linkNotice = useWorldLinkNotice()
  const scope = linkNotice ? null : route
  const worldId = scope?.id
  const contextBar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const bar = contextBar.current
    const shell = bar?.parentElement
    if (!bar || !shell) return
    const measure = () => shell.style.setProperty('--atlas-context-height', `${bar.offsetHeight}px`)
    const observer = new ResizeObserver(measure)
    measure()
    observer.observe(bar)
    return () => {
      observer.disconnect()
      shell.style.removeProperty('--atlas-context-height')
    }
  }, [worldId])
  const [search, setSearch] = useSearchParams()
  const map = useMatch('/worlds/:worldName/:view/:planetId?')?.params
  const globalMap = map?.view === 'map' || map?.view === 'globe'
  const inPacks = Boolean(useMatch('/packs'))
  const legacyLocal3d = useMatch('/local3d')
  const exploreRoute = useMatch('/worlds/:worldName/explore/*')
  const inExplore = Boolean(legacyLocal3d) || Boolean(exploreRoute)
  const region = inPacks || inExplore
  const stellar = map?.view === 'viewer3d'
  const focus = stellar ? search.get('focus') : null
  const catalog = useQuery({
    queryKey: ['systemCatalog', worldId, scope?.branch],
    queryFn: () => api.getSystemCatalog(scope!.id, scope!.branch),
    enabled: Boolean(scope && stellar), retry: false,
  })
  const stellarInputs = useQuery({
    queryKey: stellarKey(worldId ?? '', scope?.branch ?? null),
    queryFn: () => api.getStellarParameters(scope!.id, scope!.branch),
    enabled: Boolean(scope && stellar && search.get('clean') !== '1' && catalog.data?.stars?.length), retry: false,
  })
  const editorCatalog = reconcileBodies(catalog.data, stellarInputs.data)
  const selectedPlanet = map?.planetId ?? (editorCatalog?.bodies?.some(body => body.id === focus) ? focus : null)
    ?? (region ? search.get('planet') : null)
  const previousLayer = search.get('layer')
  const preferred: WorldParameterSection = stellar ? 'astronomy'
    : previousLayer && climateLayers.has(previousLayer) ? 'climate' : 'terrain'
  const epsPreview = search.get('ourEpsPreview') === '1'
  const requestedLab = globalMap && (search.get('trial') === 'climate' || search.get('trial') === 'civilization' || search.get('trial') === 'geology' || epsPreview)
  const requestedEditor = stellar && (search.has('editOrbit') || search.has('editBody')) && !search.has('scale') ? 'astronomy'
    : !requestedLab && search.get('tab') === 'parameters' ? 'terrain' : null
  const scopeKey = scope ? JSON.stringify([isStaticMode() ? window.location.pathname : import.meta.env.BASE_URL,
    scope.id, scope.branch]) : null
  const [editorPanel, setEditorPanel] = useState<{ key: string; section: WorldParameterSection } | null>(null)
  const [labScope, setLabScope] = useState<string | null>(null)
  const [trialState, setTrialState] = useState<{ scope: string; locked: boolean } | null>(null)
  const activeTrials = trialState !== null && trialState.scope === scopeKey
  const trialLocked = activeTrials && trialState.locked
  const [climateLabHost, setClimateLabHost] = useState<HTMLDivElement | null>(null)
  const [climateLabTabsHost, setClimateLabTabsHost] = useState<HTMLDivElement | null>(null)
  const [draftCounts, setDraftCounts] = useState(() => Object.fromEntries(
    Object.entries(readWorkspaceDraft<Record<string, Record<string, number>>>(draftCountsKey) ?? {}).map(([key, group]) =>
      [key, Object.fromEntries(Object.entries(group).filter(([id]) =>
        id !== 'browser-planet' && !id.startsWith('climate:') && !id.startsWith('formal-climate:')))]),
  ))
  const [planetEditor, registerEditor] = useState<PlanetEditorLink | null>(null)
  const [parameterDrafts, setParameterDrafts] = useState<{
    scope: string; sections: Partial<Record<WorldParameterSection, WorkspaceDraft>>
  } | null>(null)
  const drafts = parameterDrafts?.scope === scopeKey ? Object.values(parameterDrafts.sections) : []
  const editorTrigger = useRef<HTMLElement | null>(null)
  const clean = search.get('clean') === '1'
  const activeSection = editorPanel?.key === scopeKey && !clean ? editorPanel.section : null
  const editorOpen = activeSection !== null
  const climateLabOpen = globalMap && !clean && labScope !== null && labScope === scopeKey
  const dirty = scopeKey ? Object.values(draftCounts[scopeKey] ?? {}).reduce((total, count) => total + count, 0) : 0
  const worldParameters = useQuery({
    queryKey: worldParametersKey(scope?.id ?? '', scope?.branch ?? null),
    queryFn: () => api.getWorldParameters(scope!.id, scope!.branch),
    enabled: Boolean(scope && (editorOpen || climateLabOpen || dirty > 0)), retry: false,
  })
  const [parameterTarget, setParameterTarget] = useState<{ key: string; id: string }>()
  const targetKey = JSON.stringify([scopeKey, pathname, selectedPlanet])
  const choices = worldParameters.data?.planets ?? []
  const primary = worldParameters.data?.planet?.id
  const pendingTarget = scopeKey && Object.keys(draftCounts[scopeKey] ?? {}).find(key =>
    key.startsWith('planet:') || key.startsWith('forcing:'))?.split(':')[1]
  const requested = parameterTarget?.key === targetKey ? parameterTarget.id : selectedPlanet || pendingTarget
  const planet = choices.find(item => item.id === requested)?.id ?? selectedPlanet ?? primary ?? null
  const section = activeSection ?? preferred
  useEffect(() => {
    if (requestedEditor && scopeKey) setEditorPanel({ key: scopeKey, section: requestedEditor })
    if (requestedLab && scopeKey) setLabScope(scopeKey)
  }, [requestedEditor, requestedLab, scopeKey])
  useEffect(() => { writeWorkspaceDraft(draftCountsKey, draftCounts) }, [draftCounts])
  const reportDraft = useCallback((key: string, count: number) => {
    if (!scopeKey) return
    setDraftCounts(previous => {
      const group = previous[scopeKey] ?? {}
      if ((group[key] ?? 0) === count) return previous
      const next = { ...group }
      if (count) next[key] = count
      else delete next[key]
      return { ...previous, [scopeKey]: next }
    })
  }, [scopeKey])
  const reportParameterDraft = useCallback((section: WorldParameterSection, draft: WorkspaceDraft | null) => {
    if (!scopeKey) return
    setParameterDrafts(previous => {
      const sections = previous?.scope === scopeKey ? previous.sections : {}
      if (JSON.stringify(sections[section] ?? null) === JSON.stringify(draft)) return previous
      const next = { ...sections }
      if (draft) next[section] = draft
      else delete next[section]
      return { scope: scopeKey, sections: next }
    })
  }, [scopeKey])
  const openEditor = useCallback((next = preferred) => {
    if (!scopeKey || !worldId) return
    editorTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setEditorPanel({ key: scopeKey, section: next })
  }, [preferred, scopeKey, worldId])
  const closeEditor = useCallback(() => {
    setEditorPanel(null)
    if (search.has('editOrbit') || search.has('editBody')) {
      const next = new URLSearchParams(search)
      next.delete('editOrbit')
      next.delete('editBody')
      setSearch(next, { replace: true })
    }
    const trigger = editorTrigger.current
    if (trigger && trigger.getClientRects().length && trigger !== document.body && getComputedStyle(trigger).visibility === 'visible') {
      trigger.focus({ preventScroll: true })
    } else {
      const button = document.getElementById(worldParametersButtonId)
      if (button && getComputedStyle(button).visibility === 'visible') button.focus({ preventScroll: true })
      else menu.current?.focus({ preventScroll: true })
    }
  }, [search, setSearch])
  const openClimateLab = useCallback(() => {
    if (!globalMap || !scopeKey || !worldId) return
    setLabScope(scopeKey)
  }, [globalMap, scopeKey, worldId])
  const closeClimateLab = useCallback(() => {
    setLabScope(null)
    document.getElementById(climateLabButtonId)?.focus({ preventScroll: true })
  }, [])
  const reportTrials = useCallback((active: boolean, locked: boolean) => {
    if (!scopeKey) return
    setTrialState(current => active ? { scope: scopeKey, locked } : current?.scope === scopeKey ? null : current)
  }, [scopeKey])
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const main = useRef<HTMLElement>(null)
  const menu = useRef<HTMLButtonElement>(null)
  const visualView = globalMap || region || stellar || map?.view === 'sky' || map?.view === 'city'
  const [sidebarCollapsed, toggleCollapse] = useSidebarPreference(visualView ? 'viewer' : 'workspace')

  useEffect(() => {
    if (!sidebarOpen) return
    const desktop = window.matchMedia('(min-width: 768px)')
    const dismiss = () => { if (desktop.matches) setSidebarOpen(false) }
    desktop.addEventListener('change', dismiss)
    return () => desktop.removeEventListener('change', dismiss)
  }, [sidebarOpen])

  const openSidebar = useCallback(() => setSidebarOpen(true), [])
  const closeSidebar = useCallback(() => {
    setSidebarOpen(false)
    if (sidebarOpen) menu.current?.focus()
  }, [sidebarOpen])
  const workspaceLayout = climateLabOpen
    ? editorOpen ? 'atlas-workspaces-both' : 'atlas-lab-only'
    : 'flex-col md:flex-row'

  const handleToggle = useCallback(() => {
    if (sidebarOpen) closeSidebar()
    else openSidebar()
  }, [sidebarOpen, openSidebar, closeSidebar])

  return (
    <div className="atlas-shell flex min-h-screen bg-space-bg text-space-text" onKeyDown={(event) => {
      if (event.key === 'Escape' && sidebarOpen && !event.defaultPrevented) {
        closeSidebar()
      }
    }}>
      <a href="#main-content" onClick={(event) => {
        event.preventDefault()
        main.current?.focus()
      }} className="sr-only z-[60] bg-space-panel p-3 text-neon-cyan focus:not-sr-only focus:fixed focus:left-2 focus:top-2">
        {t('action.skipToContent')}
      </a>
      {/* Mobile backdrop — click to close sidebar */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 md:hidden"
          onClick={closeSidebar}
        />
      )}

      <Sidebar
        open={sidebarOpen}
        collapsed={sidebarCollapsed && !sidebarOpen}
        scope={scope}
        onClose={closeSidebar}
        onToggleCollapse={toggleCollapse}
        editorOpen={editorOpen}
        onOpenEditor={!scope || search.get('clean') === '1' ? undefined : () => {
          setSidebarOpen(false)
          if (editorOpen) closeEditor()
          else openEditor()
        }}
      />

      <div data-global-map={globalMap ? '' : undefined} className={`${scope ? 'atlas-world-shell' : ''} flex flex-col flex-1 min-w-0`}>
        {/* Top bar — mobile only. Desktop: sidebar collapse is self-contained. */}
        <header className="atlas-mobile-header md:hidden flex h-14 shrink-0 items-center gap-2 px-3 bg-space-bar border-b border-space-border sticky top-0 z-20">
          <button
            ref={menu}
            type="button"
            onClick={handleToggle}
            className="inline-flex size-11 items-center justify-center rounded text-gray-300 hover:bg-space-surface"
            aria-label={t('action.toggleMenu')}
            aria-expanded={sidebarOpen}
            aria-controls="site-sidebar"
            data-tutorial-anchor="parametersMenu"
          >
            <AtlasIcon name="menu" />
          </button>
          <Link to="/" className="inline-flex min-h-11 items-center gap-2 text-base font-semibold tracking-tight">
            <AppBrand />
          </Link>
          {globalMap && <div id="mobile-map-tools" className="ml-auto empty:hidden" />}
        </header>
        {isStaticMode() && <BrowserBuildNotice />}

        {scope && <div ref={contextBar} className="sticky top-14 z-20 flex min-h-9 shrink-0 items-center border-b border-space-border bg-space-bar px-3 py-1.5 sm:px-5 md:top-0 md:py-1">
          <WorldContext scope={scope} draftCount={dirty} activeTrials={activeTrials} drafts={drafts}
            planet={planet}
            onBranchDraftSaved={draft => {
              const key = draft.kind === 'grid' ? 'grid' : (draft.kind === 'world' ? 'planet:' : 'forcing:') + draft.planet
              reportDraft(key, 0)
            }}
            onEditDraft={() => {
              const keys = scopeKey ? Object.keys(draftCounts[scopeKey] ?? {}) : []
              const orbit = keys.find(key => key.startsWith('orbit:') || key.startsWith('body:'))
              if (orbit) {
                const next = new URLSearchParams(search)
                next.delete('editStar')
                next.delete('editBody')
                next.delete('editOrbit')
                const id = orbit.slice(orbit.indexOf(':') + 1)
                next.set(orbit.startsWith('body:') ? 'editBody' : 'editOrbit', id)
                if (stellar) { next.delete('scale'); next.set('focus', id) }
                setSearch(next, { replace: true })
                openEditor('astronomy')
                return
              }
              const star = keys.find(key => key.startsWith('stellar:'))
              if (star) {
                const next = new URLSearchParams(search)
                if (stellar) next.delete('scale')
                next.set(stellar ? 'focus' : 'editStar', star.slice('stellar:'.length))
                setSearch(next, { replace: true })
                openEditor('astronomy')
                return
              }
              if (pendingTarget && !drafts.some(draft => draft.planet)) setParameterTarget({ key: targetKey, id: pendingTarget })
              openEditor(drafts.some(draft => draft.changes.some(change => change.section === 'climate')) ? 'climate'
                : scopeKey && draftCounts[scopeKey]?.grid ? 'terrain' : 'astronomy')
            }} />
        </div>}

        <WorldParameterContext.Provider value={{ scope, planet, planetEditor, registerEditor, open: editorOpen, section,
          climateLab: { host: climateLabHost, tabsHost: climateLabTabsHost, open: climateLabOpen,
            show: openClimateLab, close: closeClimateLab, reportTrials },
          stellarInputs: stellarInputs.data, structureLocked: dirty > 0 || trialLocked,
          openEditor, closeEditor, reportDraft, drafts, reportParameterDraft }}>
          <div className={`flex min-w-0 flex-1 ${workspaceLayout} ${editorOpen || climateLabOpen ? 'atlas-parameter-split' : ''}`}>
            {scope && scopeKey && <WorldParameterEditor key={scopeKey}
              inViewer={stellar && !['neighborhood', 'galaxy'].includes(search.get('scale') ?? '')}
              catalog={editorCatalog} world={scope.id} branch={scope.branch}
              choices={choices} primary={primary} choosePlanet={id => setParameterTarget({ key: targetKey, id })}
              scopeKey={scopeKey} planet={planet} open={editorOpen} section={section} locked={trialLocked} hasDrafts={dirty > 0}
              selectSection={next => setEditorPanel({ key: scopeKey, section: next })}
              close={closeEditor} reportDraft={reportDraft} />}
            <main id="main-content" ref={main} tabIndex={-1} className="relative min-w-0 flex-1 overflow-auto">
              {linkNotice ?? <ErrorBoundary route={pathname}><Outlet /></ErrorBoundary>}
            </main>
            {globalMap && <WorldWorkspacePane id={climateLabPanelId} title={t('map:workbench.lab')}
              open={climateLabOpen} close={closeClimateLab} closeLabel={t('map:workbench.collapseLab')} compact
              navigation={<div ref={setClimateLabTabsHost} />}>
              <div ref={setClimateLabHost} className="min-h-0 flex-1 overflow-auto p-3">
                {climateLabOpen && !planet && <p role="status" className="text-sm text-gray-300">{t('worlds:parameters.climateNeedsPlanet')}</p>}
              </div>
            </WorldWorkspacePane>}
          </div>
        </WorldParameterContext.Provider>
        <WorkflowTutorial />
      </div>
      <SettingsDrawer />
    </div>
  )
}
