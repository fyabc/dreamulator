import { lazy, Suspense, useEffect } from 'react'
import { HashRouter, BrowserRouter, Routes, Route, Navigate, useMatch, useParams, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { warmMapTerrain } from './viewers/map/mapStartup'
import Layout from './components/Layout'
import WebGLView from './components/WebGLView'
import { isStaticMode } from './api/mode'
import { developerModeAvailable, DeveloperModeOverride, useDeveloperMode } from './stores/devModeStore'
import { readRegionWindow, REGION_WINDOW_PARAM } from './viewers/map/regionWindow'
import { spanToHeightKm } from './viewers/map/crossScaleZoom'

const EpsPreviewPage = import.meta.env.DEV && import.meta.env.VITE_EPS_LIVE_PREVIEW === '1'
  ? lazy(() => import('./pages/EpsPreviewPage')) : null

// Keep viewer and documentation dependencies behind their routes.
const HomePage = lazy(() => import('./pages/HomePage'))
const WorldList = lazy(() => import('./pages/WorldList'))
const SettingNotebook = lazy(() => import('./pages/SettingNotebook'))
const WorldDetail = lazy(() => import('./pages/WorldDetail'))
const loadMap = () => import('./pages/MapViewerPage')
const MapViewerPage = lazy(loadMap)
const StellarSystemViewerPage = lazy(() => import('./pages/StellarSystemViewerPage'))
const loadGlobe = () => import('./pages/GlobeViewerPage')
const GlobeViewerPage = lazy(loadGlobe)
const WorldProjectionPage = lazy(() => import('./pages/WorldProjectionPage'))
const ProjectionPage = lazy(() => import('./pages/ProjectionPage'))
const SkyViewerPage = lazy(() => import('./pages/SkyViewerPage'))
const CivMapEditorPage = lazy(() => import('./pages/CivMapEditorPage'))
const PackViewerPage = lazy(() => import('./pages/PackViewerPage'))
const ExplorePage = lazy(() => import('./pages/ExplorePage'))
const LicensePage = lazy(() => import('./pages/LicensePage'))
const HelpPage = lazy(() => import('./pages/HelpPage'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
const PlaygroundPage = lazy(() => import('./pages/PlaygroundPage'))
const NewWorldPage = lazy(() => import('./pages/NewWorldPage'))
const MapWorkbenchRoute = lazy(() => import('./pages/MapWorkbenchRoute'))
const TerrainDiagnosticsPage = lazy(() => import('./pages/TerrainDiagnosticsPage'))
const CityViewerPage = lazy(() => import('./pages/CityViewerPage'))

function TerrainDiagnosticsRoute() {
  const { enabled } = useDeveloperMode()
  return enabled ? <TerrainDiagnosticsPage /> : <Navigate to="/settings" replace />
}

function PageFallback() {
  const client = useQueryClient()
  const { worldName, view, planetId } = useMatch('/worlds/:worldName/:view/:planetId?')?.params ?? {}
  const [search] = useSearchParams()
  useEffect(() => {
    if (!worldName || (view !== 'map' && view !== 'globe') || typeof WebGL2RenderingContext === 'undefined') return
    const controller = new AbortController()
    // The viewer owns error reporting and retry once its module has loaded.
    void (view === 'map' ? loadMap() : loadGlobe()).catch(() => {})
    void warmMapTerrain(client, worldName, planetId, search, controller.signal).catch(() => {})
    return () => controller.abort()
  }, [client, worldName, view, planetId, search])

  return (
    <div className="flex items-center justify-center min-h-[60vh]">
      <div className="animate-spin h-8 w-8 border-4 border-blue-400 border-t-transparent rounded-full" />
    </div>
  )
}

/** Old /local3d deep links convert to the continuous explore camera state. */
function LegacyLocal3DLink() {
  const [current] = useSearchParams()
  const world = current.get('world') ?? ''
  const planet = current.get('planet') ?? ''
  const radius = Number(current.get('radius')) || 6371
  const win = readRegionWindow(current.get(REGION_WINDOW_PARAM), radius)
  const search = new URLSearchParams(current)
  search.delete(REGION_WINDOW_PARAM)
  if (win) {
    search.set('lat', String(win.lat))
    search.set('lon', String(win.lon))
    search.set('height', spanToHeightKm(win.spanKm).toFixed(3))
  }
  const target = world && planet
    ? `/worlds/${encodeURIComponent(world)}/explore/${encodeURIComponent(planet)}?${search}`
    : `/worlds?${search}`
  return <Navigate to={target} replace />
}

function LegacyProjectLink() {
  const { projectId } = useParams()
  const [current] = useSearchParams()
  const search = new URLSearchParams(current)
  search.set('tab', 'data')
  return <Navigate to={projectId ? `/worlds/${encodeURIComponent(projectId)}?${search}` : '/worlds'} replace />
}

function App() {
  // HashRouter for GitHub Pages (no server-side SPA fallback),
  // BrowserRouter for local dev with FastAPI backend.
  const staticMode = isStaticMode()
  const Router = staticMode ? HashRouter : BrowserRouter
  const base = import.meta.env.BASE_URL

  return (
    <Router basename={!staticMode && base.startsWith('/') ? base : undefined}>
      <Suspense fallback={<PageFallback />}>
        <Routes>
          <Route path="/" element={<Layout />}>
            <Route index element={<HomePage />} />
            <Route path="world-info" element={<Navigate to="/worlds" replace />} />
            <Route path="projection" element={<ProjectionPage />} />
            <Route path="new-world" element={<NewWorldPage />} />
            <Route path="worlds" element={<WorldList />} />
            {staticMode && <>
              <Route path="projects" element={<Navigate to="/worlds" replace />} />
              <Route path="projects/:projectId" element={<LegacyProjectLink />} />
            </>}
            <Route element={<MapWorkbenchRoute />}>
              <Route path="worlds/:worldName" element={<WorldDetail />} />
              <Route path="worlds/:worldName/notes" element={<SettingNotebook />} />
              <Route path="worlds/:worldName/map" element={<WebGLView view="map"><MapViewerPage /></WebGLView>} />
              <Route path="worlds/:worldName/map/:planetId" element={<WebGLView view="map"><MapViewerPage /></WebGLView>} />
              <Route path="worlds/:worldName/globe/:planetId?" element={<WebGLView view="map"><GlobeViewerPage /></WebGLView>} />
              <Route path="worlds/:worldName/viewer3d" element={<WebGLView view="viewer3d"><StellarSystemViewerPage /></WebGLView>} />
              <Route path="worlds/:worldName/projection" element={<WorldProjectionPage />} />
              <Route path="worlds/:worldName/sky/:bodyId?" element={<SkyViewerPage />} />
              <Route path="packs" element={<PackViewerPage />} />
              <Route path="worlds/:worldName/explore/:planetId?" element={<WebGLView view="explore"><ExplorePage /></WebGLView>} />
              <Route path="worlds/:worldName/city" element={<CityViewerPage />} />
              <Route path="worlds/:worldName/city/:settlementKey" element={<CityViewerPage />} />
              <Route path="local3d" element={<LegacyLocal3DLink />} />
            </Route>
            <Route path="playground" element={<PlaygroundPage />} />
            <Route path="license" element={<LicensePage />} />
            <Route path="help" element={<HelpPage />} />
            <Route path="settings" element={<SettingsPage />} />
            {developerModeAvailable && <Route path="dev/terrain" element={<TerrainDiagnosticsRoute />} />}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
          {EpsPreviewPage && !staticMode && <Route element={<DeveloperModeOverride.Provider value><Layout /></DeveloperModeOverride.Provider>}>
            <Route path="/dev/eps" element={<WebGLView view="playground"><EpsPreviewPage /></WebGLView>} />
          </Route>}
          {/* Full-page workspaces (no Layout wrapper) */}
          <Route path="worlds/:worldName/civmap" element={<CivMapEditorPage />} />
          <Route path="worlds/:worldName/civmap/:branchName" element={<CivMapEditorPage />} />
        </Routes>
      </Suspense>
    </Router>
  )
}

export default App
