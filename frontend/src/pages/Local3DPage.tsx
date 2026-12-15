/**
 * Local 3D voxel view of one selection (G3). The URL carries the same window
 * parameters as the packs page plus the voxel source (tier/seed/trees) and the
 * camera mode (walk=1, look=drag for pointer-lock-free capture, autoOrbit=1).
 * Clean mode (?clean=1) hides every overlay for capture; the workspace owns it.
 */

import { useCallback, useMemo } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../components/AtlasIcon'
import { useCrossScaleZoomStore } from '../stores/crossScaleZoomSettings'
import { readRegionWindow, REGION_WINDOW_PARAM, windowSpanY } from '../viewers/map/regionWindow'
import RegionMapWorkspace from '../viewers/packs/RegionMapWorkspace'
import VoxelViewer from '../viewers/voxel/VoxelViewer.tsx'
import { useVoxelWindow, type VoxelWindowRequest } from '../viewers/voxel/useVoxelWindow.ts'

export default function Local3DPage() {
  const { t } = useTranslation('map')
  const [search, setSearchParams] = useSearchParams()
  const world = search.get('world') ?? ''
  const planet = search.get('planet') ?? ''
  const branch = search.get('branch') || null
  const radiusKm = Number(search.get('radius')) || 6371
  const selection = readRegionWindow(search.get(REGION_WINDOW_PARAM), radiusKm)
  const tierParam = search.get('tier')
  const tier = tierParam === '30m' ? '30m' : '90m'
  const seed = Number(search.get('seed')) || 42
  const trees = search.get('trees') !== '0'
  const walk = search.get('walk') === '1'
  const lookDrag = search.get('look') === 'drag'
  const autoOrbit = search.get('autoOrbit') === '1'
  const cleanMode = search.get('clean') === '1'

  const setWalk = useCallback((next: boolean) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev)
      if (next) params.set('walk', '1')
      else params.delete('walk')
      return params
    }, { replace: true })
  }, [setSearchParams])

  const backTo = useMemo(() => {
    const params = new URLSearchParams()
    params.set('world', world)
    params.set('planet', planet)
    if (branch) params.set('branch', branch)
    params.set('radius', String(radiusKm))
    if (selection) params.set(REGION_WINDOW_PARAM, search.get(REGION_WINDOW_PARAM)!)
    params.set('tier', tier)
    return `/packs?${params}`
  }, [world, planet, branch, radiusKm, selection, search, tier])

  const request = useMemo(() => selection ? {
    world, planet, branch, selection, radiusKm, tier, seed, trees,
  } : null, [world, planet, branch, selection, radiusKm, tier, seed, trees])

  if (!world || !planet || !selection || !request) {
    return (
      <div className="space-y-3 p-4">
        <p role="alert" className="text-sm text-red-300">{t('packs.export.invalidSelection')}</p>
        <Link to="/packs" className="inline-flex min-h-11 items-center text-sm text-neon-cyan hover:underline">
          {t('regionWindow.back')}
        </Link>
      </div>
    )
  }
  return <Local3DInner request={request} backTo={backTo} walk={walk} lookDrag={lookDrag}
    autoOrbit={autoOrbit} cleanMode={cleanMode} setWalk={setWalk}
    summary={t('regionWindow.summary', { lat: selection.lat, lon: selection.lon, spanKm: selection.spanKm, spanKmY: windowSpanY(selection) })} />
}

function useZoomOutToRegion(backTo: string): (() => void) | undefined {
  const navigate = useNavigate()
  const enabled = useCrossScaleZoomStore((s) => s.local3dToRegion)
  return enabled ? () => navigate(backTo) : undefined
}

interface InnerProps {
  request: VoxelWindowRequest
  backTo: string
  walk: boolean
  lookDrag: boolean
  autoOrbit: boolean
  cleanMode: boolean
  setWalk: (next: boolean) => void
  summary: string
}

function Local3DInner({ request, backTo, walk, lookDrag, autoOrbit, cleanMode, setWalk, summary }: InnerProps) {
  const { t } = useTranslation('map')
  const voxel = useVoxelWindow(request)
  const { manifest } = voxel
  const onZoomOutPastMax = useZoomOutToRegion(backTo)

  const notices: string[] = []
  if (manifest && voxel.engine === 'browser') notices.push(t('local3d.browserEngine', { m: Math.round(manifest.hScaleM) }))
  if (manifest && !manifest.hydrology) notices.push(t('local3d.noHydrology'))
  if (manifest && !manifest.climateDriven) notices.push(t('local3d.noClimate'))
  if (walk) notices.push(t('local3d.walkHint'))

  return (
    <RegionMapWorkspace backTo={backTo} backLabel={t('regionWindow.back')} subtitle={summary}
      canRefine={false}
      tools={
        <div className="flex items-center gap-2 text-xs text-gray-300">
          <button type="button" onClick={() => setWalk(!walk)}
            aria-pressed={walk}
            title={t(walk ? 'local3d.toOrbitHint' : 'local3d.toWalkHint')}
            className={`inline-flex min-h-11 items-center gap-1.5 rounded border px-2.5 lg:min-h-9 ${
              walk ? 'border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan' : 'border-space-border text-gray-300 hover:border-gray-500 hover:text-gray-100'
            }`}>
            <AtlasIcon name={walk ? 'compass' : 'play'} className="size-4" />
            <span>{t(walk ? 'local3d.toOrbit' : 'local3d.toWalk')}</span>
          </button>
          <span className="rounded border border-space-border px-2 py-1 font-mono text-[11px] text-gray-400">
            {request.tier}{manifest ? ` · ${manifest.blocksX}×${manifest.blocksZ}` : ''}
          </span>
        </div>
      }>
      {voxel.loading && (
        <div className="absolute inset-0 grid place-content-center text-sm text-gray-400">
          <p role="status">{t('local3d.preparing')}</p>
        </div>
      )}
      {voxel.failed && (
        <div className="absolute inset-0 grid place-content-center gap-2 p-4 text-center text-sm text-gray-400">
          <p role="alert">{t('local3d.failed')}</p>
          <button type="button" className="min-h-11 text-neon-cyan hover:underline" onClick={() => void voxel.retry()}>
            {t('packs.export.retry')}
          </button>
        </div>
      )}
      {manifest && (
        <VoxelViewer manifest={manifest} scope={voxel.scope} walk={walk} lookDrag={lookDrag}
          autoOrbit={autoOrbit} onWalkChange={setWalk} onStale={voxel.onStale}
          onZoomOutPastMax={onZoomOutPastMax} localSource={voxel.localSource ?? undefined} />
      )}
      {!cleanMode && notices.length > 0 && (
        <div className="pointer-events-none absolute left-3 top-3 z-[460] max-w-[80%] space-y-1">
          {notices.map((notice) => (
            <p key={notice} role="status" className="w-fit rounded border border-space-border bg-space-panel/90 px-2 py-1 text-xs text-gray-300">
              {notice}
            </p>
          ))}
        </div>
      )}
    </RegionMapWorkspace>
  )
}
