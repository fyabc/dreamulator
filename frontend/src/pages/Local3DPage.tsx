/**
 * Local 3D surface view of one selection (G3). The URL carries the same window
 * parameters as the packs page plus the source tier and the camera mode (walk=1).
 * The screen picture is a smooth heightfield with the composer's Whittaker
 * surface colours (author ruling: on-screen voxel retired; the voxel mesher stays
 * for MC export / an optional style). Clean mode (?clean=1) hides every overlay
 * for capture; the workspace owns it.
 */

import { useCallback, useMemo } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../components/AtlasIcon'
import { readRegionWindow, REGION_WINDOW_PARAM, windowSpanY } from '../viewers/map/regionWindow'
import RegionMapWorkspace from '../viewers/packs/RegionMapWorkspace'
import RegionPreview from '../viewers/voxel/RegionPreview'
import { useVoxelWindow, type VoxelWindowRequest } from '../viewers/voxel/useVoxelWindow.ts'
import { useWorldSystemCatalog } from '../components/world/useWorldSystemCatalog'
import { horizonColor, zenithColor } from '../viewers/voxel/atmosphereSky'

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
  return <Local3DInner request={request} backTo={backTo} walk={walk}
    cleanMode={cleanMode} setWalk={setWalk}
    summary={t('regionWindow.summary', { lat: selection.lat, lon: selection.lon, spanKm: selection.spanKm, spanKmY: windowSpanY(selection) })} />
}

interface InnerProps {
  request: VoxelWindowRequest
  backTo: string
  walk: boolean
  cleanMode: boolean
  setWalk: (next: boolean) => void
  summary: string
}

function Local3DInner({ request, backTo, walk, cleanMode, setWalk, summary }: InnerProps) {
  const { t } = useTranslation('map')
  const voxel = useVoxelWindow(request)
  const { manifest } = voxel
  const { catalog } = useWorldSystemCatalog(request.world, request.branch)
  const pressure = catalog?.bodies?.find(b => b.id === request.planet)?.atmosphere?.surface_pressure_atm
  const horizon = useMemo(() => horizonColor(pressure), [pressure])
  const zenith = useMemo(() => zenithColor(pressure), [pressure])

  const notices: string[] = []
  if (walk) notices.push(t('local3d.walkHint'))
  if (voxel.preview) notices.push(t('local3d.previewBanner'))

  return (
    <RegionMapWorkspace backTo={backTo} backLabel={t('regionWindow.back')} subtitle={summary}
      title={t('packs.entry.local3d')} canRefine={false} inlineTools
      tools={
        <div className="flex items-center gap-2 text-xs text-gray-300">
          {voxel.preview && (
            <Link to={`/packs?world=${encodeURIComponent(request.world)}&planet=${encodeURIComponent(request.planet)}${request.branch ? `&branch=${encodeURIComponent(request.branch)}` : ''}&radius=${request.radiusKm}&window=${request.selection.lat},${request.selection.lon},${request.selection.spanKm}`}
              className="inline-flex min-h-11 items-center gap-1.5 rounded border border-neon-cyan/60 bg-neon-cyan/15 px-2.5 text-neon-cyan lg:min-h-9">
              {t('local3d.refineHere')}
            </Link>
          )}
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
      <RegionPreview request={request} meta={voxel.meta} horizon={horizon} zenith={zenith} walk={walk} />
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
