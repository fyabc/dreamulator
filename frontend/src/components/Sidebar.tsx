import { useEffect, useRef, useState, type FocusEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Link, useLocation, useMatch } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import AtlasIcon, { type AtlasIconName } from './AtlasIcon'
import VersionStamp from './VersionStamp'
import { worldDataPath, worldOverviewPath } from '../projects/projectStore'
import { hasProjectHeightmap } from '../projects/elevationProject'
import { heightmapPlanet } from '../projects/heightmapWorld'
import type { WorldScope } from './world/useWorldScope'
import { useDevModeStore } from '../stores/devModeStore'
import { useSettingsDrawerStore } from '../stores/settingsDrawerStore'
import { worldParametersButtonId, worldParametersPanelId } from './world/worldParameterWorkspace'

interface SidebarProps {
  open: boolean
  collapsed: boolean
  scope: WorldScope | null
  onClose: () => void
  onToggleCollapse: () => void
  editorOpen?: boolean
  onOpenEditor?: () => void
}

interface NavigationItem {
  path: string
  label: string
  icon: AtlasIconName
  matchMap?: boolean
  matchPrefix?: boolean
  tab?: string
  iconOnly?: boolean
  onClick?: () => void
}

interface SidebarHint {
  label: string
  anchor: HTMLElement
  left: number
  top: number
}

export default function Sidebar({
  open,
  collapsed,
  scope,
  onClose,
  onToggleCollapse,
  editorOpen,
  onOpenEditor,
}: SidebarProps) {
  const location = useLocation()
  const { t } = useTranslation()
  const developerMode = useDevModeStore((s) => s.devMode)
  const settingsOpen = useSettingsDrawerStore((s) => s.open)
  const closeSettings = useSettingsDrawerStore((s) => s.closeDrawer)
  const closeButton = useRef<HTMLButtonElement>(null)
  const hintElement = useRef<HTMLDivElement>(null)
  const [hint, setHint] = useState<SidebarHint | null>(null)
  useEffect(() => {
    if (open) closeButton.current?.focus()
  }, [open])
  useEffect(() => {
    setHint(null)
  }, [collapsed, developerMode, location.pathname])
  useEffect(() => {
    if (!hint) return
    const dismissHint = () => setHint(null)
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismissHint()
    }
    window.addEventListener('keydown', dismissOnEscape)
    window.addEventListener('resize', dismissHint)
    return () => {
      window.removeEventListener('keydown', dismissOnEscape)
      window.removeEventListener('resize', dismissHint)
    }
  }, [hint])

  // The brand mark at the top is the home entry; the list starts at worlds.
  const navItems: NavigationItem[] = [
    { path: '/worlds', label: t('nav.worlds'), icon: 'worlds' },
    { path: '/new-world', label: t('worlds:action.newWorld'), icon: 'import' },
  ]

  // World-specific nav items (shown when viewing a world)
  // Carry search params (e.g. ?branch=xxx) to preserve branch selection
  const search = new URLSearchParams(location.search)
  const detailTab = search.get('tab') ?? 'overview'
  const branchQuery = scope?.branch ? `?${new URLSearchParams({ branch: scope.branch })}` : ''
  const mapParams = new URLSearchParams(branchQuery)
  if (search.get('result') === 'development') mapParams.set('result', 'development')
  const mapQuery = mapParams.size ? `?${mapParams}` : ''
  const worldPath = scope ? worldOverviewPath(scope.id) : ''
  const browserWorld = scope?.browserWorld ?? null
  const browserMapPlanet = browserWorld
    ? Object.keys(browserWorld.build?.maps ?? {})[0] ??
      (hasProjectHeightmap(browserWorld) ? heightmapPlanet : null)
    : null
  const browserHasMap = Boolean(browserMapPlanet)
  const browserHasAstronomy = Boolean(browserWorld &&
    (browserWorld.build || hasProjectHeightmap(browserWorld)))
  const browserMapPath = browserMapPlanet
    ? `${worldPath}/map/${encodeURIComponent(browserMapPlanet)}`
    : null
  const regionParams = new URLSearchParams()
  if (scope) {
    regionParams.set('world', scope.id)
    if (scope.branch) regionParams.set('branch', scope.branch)
    if (scope.browserWorld && browserMapPlanet) regionParams.set('planet', browserMapPlanet)
  }
  const exploreParams = new URLSearchParams(regionParams)
  for (const key of ['planet', 'radius', 'tier', 'walk', 'clean']) {
    const value = search.get(key)
    if (value) exploreParams.set(key, value)
  }
  // The local 3D entry stays in the sidebar on every world page, not only on
  // the region map: the planet comes from the address, the open map route, or
  // the world's first planet when neither carries one.
  const routePlanet = useMatch('/worlds/:worldName/:view/:planetId?')?.params.planetId
  const addressPlanet = search.get('planet') ?? routePlanet ?? null
  const fallbackPlanets = useQuery({
    queryKey: ['planets', scope?.id, scope?.branch],
    queryFn: () => api.getPlanets(scope!.id, scope!.branch),
    enabled: !!scope && !scope.browserWorld,
    retry: false,
  })
  const explorePlanet = addressPlanet ?? fallbackPlanets.data?.[0]?.id ?? browserMapPlanet ?? null
  if (explorePlanet) exploreParams.set('planet', explorePlanet)
  if (!exploreParams.has('radius')) {
    const planetRow = fallbackPlanets.data?.find((row: { id?: string }) => row.id === explorePlanet)
    const radiusEarth = Number(planetRow?.radius)
    exploreParams.set('radius', String(radiusEarth > 0 ? Math.round(radiusEarth * 6371) : 6371))
  }
  // Three groups (author ruling 2026-12-16): global entries | world scale chain
  // (overview → parameters → stellar → globe → region → local, largest to
  // smallest, mirroring the wheel zoom chain) | sky/tools (celestial view and
  // future small tools like the calendar). Frequency order was rejected: it
  // shifts with the current work phase and teaches no stable mental model.
  const overviewItem: NavigationItem | null = scope ? {
    path: `${worldPath}${branchQuery}`, label: t('nav.overview'), icon: 'overview', tab: scope.browserWorld ? 'overview' : undefined,
  } : null
  const worldNavItems: NavigationItem[] = scope ? [
    ...(!scope.browserWorld || browserHasAstronomy ? [{
      path: `${worldPath}/viewer3d${branchQuery}`, label: t('nav.viewer3d'), icon: 'system' as const,
    }] : []),
    ...(scope.browserWorld
      ? browserHasMap && browserMapPath ? [{
        path: browserMapPath, label: t('nav.map'), icon: 'globe' as const, matchMap: true,
      }] : []
      : [{
        path: `${worldPath}/globe${mapQuery}`,
        label: t('nav.map'), icon: 'globe' as const, matchMap: true,
      }]),
    ...(!scope.browserWorld || browserHasMap ? [{
      path: `/packs?${regionParams.toString()}`,
      label: t('nav.regionMap'), icon: 'layers' as const,
    }] : []),
    ...(scope && !scope.browserWorld ? [{
      path: `${worldPath}/city${branchQuery}`,
      label: t('nav.city'), icon: 'city' as const, matchPrefix: true,
    }] : []),
    // The explore view (successor of local 3D) is a step of the zoom chain; it
    // needs a planet and carries the current continuous camera state.
    ...((!scope.browserWorld || browserHasMap) && explorePlanet ? [{
      path: `${worldPath}/explore/${encodeURIComponent(explorePlanet)}?${exploreParams.toString()}`,
      label: t('nav.explore'), icon: 'terrain' as const,
    }] : []),
    ...(scope.browserWorld
      ? [{ path: worldDataPath(scope.id), label: t('worlds:worldData.title'), icon: 'folder' as const, tab: 'data' }]
      : []),
  ] : []
  const toolNavItems: NavigationItem[] = scope && (!scope.browserWorld || browserHasAstronomy) ? [
    { path: `${worldPath}/sky${branchQuery}`, label: t('nav.sky'), icon: 'stars' as const },
  ] : []

  const revealHint = (label: string, anchor: HTMLElement, iconOnly: boolean) => {
    if (!collapsed && !iconOnly) return
    const { right, top, height } = anchor.getBoundingClientRect()
    setHint({ label, anchor, left: right, top: top + height / 2 })
  }

  // Every sidebar control uses the same styled portal hint as the nav links
  // (the 世界管理 format); native title tooltips were the inconsistent ones.
  const hintHandlers = (label: string, iconOnly = false) => ({
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === 'mouse') revealHint(label, event.currentTarget, iconOnly)
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      if (event.currentTarget.matches(':focus-visible') || (event.relatedTarget instanceof Node && hintElement.current?.contains(event.relatedTarget))) return
      setHint(null)
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      if (event.currentTarget.matches(':focus-visible')) revealHint(label, event.currentTarget, iconOnly)
    },
    onBlur: () => setHint(null),
  })

  const renderNavLinks = (items: NavigationItem[]) => items.map((item) => {
    const path = item.path.split('?')[0]
    const isActive = (location.pathname === path && (!item.tab || item.tab === detailTab)) || (item.matchMap
      && /\/worlds\/[^/]+\/(?:globe|map)(?:\/|$)/.test(location.pathname))
      || (item.matchPrefix && (location.pathname === path || location.pathname.startsWith(`${path}/`)))
    return (
      <Link
        key={item.path}
        to={item.path}
        onClick={() => {
          onClose()
          item.onClick?.()
        }}
        aria-label={collapsed || item.iconOnly ? item.label : undefined}
        {...hintHandlers(item.label, item.iconOnly)}
        aria-current={isActive ? 'page' : undefined}
        className={[
          'flex items-center rounded-lg transition-all duration-200',
          item.iconOnly ? 'min-h-11 w-full max-w-11 justify-center focus-visible:outline focus-visible:outline-neon-cyan'
            : `gap-2.5 px-3 py-2 ${collapsed ? 'md:justify-center md:px-0 md:py-2.5' : ''}`,
          isActive
            ? 'bg-space-surface text-neon-cyan border border-space-border'
            : 'text-gray-400 hover:bg-space-surface hover:text-gray-200 border border-transparent',
        ].join(' ')}
      >
        <AtlasIcon name={item.icon} className="size-[18px] shrink-0" />
        {!item.iconOnly && <span className={['font-medium text-sm', collapsed ? 'md:hidden' : ''].join(' ')}>
          {item.label}
        </span>}
      </Link>
    )
  })

  return (
    <aside
      id="site-sidebar"
      className={[
        'bg-space-panel flex flex-col flex-shrink-0',
        'border-r border-space-border',
        'transition-[width,transform] duration-200 ease-in-out',
        // Mobile: fixed overlay, slide in/out
        'fixed inset-y-0 left-0 z-40 w-56',
        open ? 'translate-x-0' : 'invisible -translate-x-full md:visible',
        // Desktop: sticky so the footer (collapse toggle + version) is always at
        // the viewport bottom regardless of page height.
        'md:sticky md:top-0 md:h-screen md:translate-x-0 md:z-auto',
        collapsed ? 'md:w-16' : 'md:w-56',
      ].join(' ')}
    >
      {/* Logo + close button (mobile) */}
      <div className={`flex min-h-16 items-center justify-between border-b border-space-border ${collapsed ? 'px-4 md:justify-center md:px-1' : 'px-4'}`}>
        <Link to="/" onClick={onClose} aria-label={t('nav.home')} {...hintHandlers(t('nav.home'))}
          className={[
            'inline-flex min-h-11 items-center gap-2 rounded-lg px-2 -ml-2 text-lg font-semibold tracking-tight transition-colors',
            'hover:bg-space-surface hover:text-neon-cyan',
            location.pathname === '/' ? 'text-neon-cyan' : 'text-gray-100',
          ].join(' ')}>
          <AtlasIcon name="orbit" className="size-6 text-neon-cyan" />
          <span className={collapsed ? 'md:hidden' : ''}>Dreamulator</span>
        </Link>
        {/* Close button — mobile only */}
        <button
          ref={closeButton}
          onClick={onClose}
          className="md:hidden inline-flex size-11 items-center justify-center rounded text-gray-300 hover:bg-space-surface"
          aria-label={t('action.close')}
        >
          <AtlasIcon name="close" />
        </button>
      </div>

      {/* Navigation */}
      <nav className="flex-1 p-2.5 space-y-0.5 overflow-y-auto" onScroll={() => setHint(null)}>
        {renderNavLinks(navItems)}
        {/* World-specific nav items */}
        {scope && (
          <div role="group" aria-label={t('context.navigation', { world: scope.name })}
            className="mt-2 space-y-0.5 border-t border-space-border pt-2">
            <div className={`px-2 pb-1 text-xs font-semibold text-slate-300 ${collapsed ? 'md:hidden' : ''}`}>
              <p className="truncate" title={scope.name}>{scope.name}</p>
            </div>
            {overviewItem && renderNavLinks([overviewItem])}
            {onOpenEditor && <button id={worldParametersButtonId} type="button"
              data-tutorial-anchor="parameters" aria-label={t('worlds:parameters.edit')}
              aria-controls={worldParametersPanelId} aria-expanded={editorOpen}
              onClick={onOpenEditor} {...hintHandlers(t('worlds:parameters.edit'))}
              className={`flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left text-sm font-medium focus-visible:outline focus-visible:outline-neon-cyan ${
                collapsed ? 'md:justify-center md:px-0 md:py-2.5' : ''} ${
                editorOpen ? 'border-space-border bg-space-surface text-neon-cyan'
                  : 'border-transparent text-gray-400 hover:bg-space-surface hover:text-gray-200'}`}>
              <AtlasIcon name="sliders" className="size-[18px] shrink-0" />
              <span className={collapsed ? 'md:hidden' : ''}>{t('worlds:parameters.edit')}</span>
            </button>}
            {renderNavLinks(worldNavItems)}
          </div>
        )}
        {toolNavItems.length > 0 && (
          <div role="group" aria-label={t('nav.tools')}
            className="mt-2 space-y-0.5 border-t border-space-border pt-2">
            <div className={`px-2 pb-1 text-xs font-semibold text-slate-300 ${collapsed ? 'md:hidden' : ''}`}>
              {t('nav.tools')}
            </div>
            {renderNavLinks(toolNavItems)}
          </div>
        )}
      </nav>

      {hint && createPortal(
        <div ref={hintElement} aria-hidden="true"
          className="fixed z-50 hidden -translate-y-1/2 pl-2 md:block" style={{ left: hint.left, top: hint.top }}
          onPointerLeave={(event) => {
            if (hint.anchor.matches(':focus-visible') || (event.relatedTarget instanceof Node && hint.anchor.contains(event.relatedTarget))) return
            setHint(null)
          }}>
          <span className="block rounded-md border border-space-border bg-space-panel px-3 py-1.5 text-sm text-slate-100">{hint.label}</span>
        </div>,
        document.body,
      )}

      {/* Footer with developer tools, help and settings */}
      <div className="p-3 border-t border-space-border space-y-0.5">
        {developerMode && renderNavLinks([{
          path: '/dev/terrain', label: t('devMode.terrainDiagnostics'), icon: 'terrainRefinement',
          iconOnly: true, onClick: closeSettings,
        }])}
        {/* Help link */}
        <Link
          to="/help"
          onClick={onClose}
          aria-label={collapsed ? t('nav.help') : undefined}
          {...hintHandlers(t('nav.help'))}
          className={[
            'flex items-center gap-2 rounded-lg px-2 py-2 text-xs transition-colors',
            collapsed ? 'justify-center' : '',
            location.pathname === '/help'
              ? 'bg-space-surface text-neon-cyan'
              : 'text-gray-300 hover:bg-space-surface hover:text-gray-100',
          ].join(' ')}
        >
          <AtlasIcon name="help" className="h-5 w-5 shrink-0" />
          <span className={collapsed ? 'md:hidden' : ''}>{t('nav.help')}</span>
        </Link>
        {/* Settings slide-over drawer trigger */}
        <button data-testid="settings-open"           type="button"
          onClick={() => {
            onClose()
            useSettingsDrawerStore.getState().toggleDrawer()
          }}
          aria-label={collapsed ? t('settings.nav') : undefined}
          {...hintHandlers(t('settings.nav'))}
          className={[
            'flex w-full items-center gap-2 rounded-lg px-2 py-2 text-xs transition-colors',
            collapsed ? 'justify-center' : '',
            settingsOpen || location.pathname === '/settings'
              ? 'bg-space-surface text-neon-cyan'
              : 'text-gray-300 hover:bg-space-surface hover:text-gray-100',
          ].join(' ')}
        >
          <svg className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
          <span className={collapsed ? 'md:hidden' : ''}>{t('settings.nav')}</span>
        </button>
        {/* Desktop collapse toggle */}
        <button
          onClick={onToggleCollapse}
          className="hidden md:flex items-center w-full px-2 py-2 rounded-lg text-gray-400 hover:text-gray-200 hover:bg-space-surface transition-colors justify-center"
          aria-label={collapsed ? t('action.expandSidebar') : t('action.collapseSidebar')}
          {...hintHandlers(collapsed ? t('action.expandSidebar') : t('action.collapseSidebar'))}
        >
          <svg
            className={`w-5 h-5 transition-transform duration-200 ${collapsed ? 'rotate-180' : ''}`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 19l-7-7 7-7" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 19l-7-7 7-7" />
          </svg>
          <span className={['ml-2 text-xs', collapsed ? 'md:hidden' : ''].join(' ')}>
            {t('action.collapseSidebar')}
          </span>
        </button>
        {/* Version — auto-injected from package.json at build time */}
        <p className={['text-xs text-gray-400 mt-2 text-center', collapsed ? 'md:hidden' : ''].join(' ')}>
          <VersionStamp />
        </p>
      </div>
    </aside>
  )
}
